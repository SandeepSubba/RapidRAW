//! The fork's film stack: sidecar-owned `adjustments.negativeConversion`,
//! applied at decode time (see docs/FILM_SCANNER.md). Upstream's flat-key
//! conversion lives in `inline` and stands down when this one is enabled.

mod inline;
pub use inline::{
    PARAM_KEYS, apply_negative_conversion, effective_is_raw, fork_film_conversion_enabled, is_enabled,
};

use crate::decode::formats::is_raw_file;
use crate::decode::image_loader::load_base_image_raw;
use crate::library::sidecars::parse_virtual_path;
use crate::library::file_ops::read_file_mapped;
use crate::render::color_space::{srgb_to_working, srgb_transfer, working_to_srgb};
use glam::Vec3;
use image::{DynamicImage, Rgb32FImage};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::fs;
use std::path::Path;
use tauri::AppHandle;

use crate::app::state::AppState;
use crate::render::image_processing::downscale_f32_image;
use crate::app::settings::load_settings;
use tauri::Emitter;

#[derive(Serialize, Deserialize, Debug, Clone, Copy)]
#[serde(rename_all = "camelCase", default)]
pub struct NegativeConversionParams {
    pub red_weight: f32,
    pub green_weight: f32,
    pub blue_weight: f32,

    pub exposure: f32,
    pub contrast: f32,
}

impl Default for NegativeConversionParams {
    fn default() -> Self {
        Self {
            red_weight: 1.0,
            green_weight: 1.0,
            blue_weight: 1.0,
            exposure: 0.0,
            contrast: 1.0,
        }
    }
}

#[derive(Debug, Clone, Copy)]
pub struct ChannelBounds {
    pub min: f32,
    pub max: f32,
}

pub const DEFAULT_CLIP_BLACK: f32 = 0.001;
pub const DEFAULT_CLIP_WHITE: f32 = 0.999;

fn analyze_bounds(
    log_data: &[f32],
    width: usize,
    height: usize,
    clip_black: f32,
    clip_white: f32,
) -> [ChannelBounds; 3] {
    let margin_x = (width as f32 * 0.12) as usize;
    let margin_y = (height as f32 * 0.12) as usize;

    let est_pixels = (width.saturating_sub(margin_x * 2)) * (height.saturating_sub(margin_y * 2));
    let step = (est_pixels / 40_000).max(1);

    let mut r_vals = Vec::with_capacity(est_pixels / step);
    let mut g_vals = Vec::with_capacity(est_pixels / step);
    let mut b_vals = Vec::with_capacity(est_pixels / step);

    for y in (margin_y..(height - margin_y)).step_by(3) {
        let row_offset = y * width * 3;

        for x in (margin_x..(width - margin_x)).step_by(step) {
            let idx = row_offset + (x * 3);

            if idx + 2 < log_data.len() {
                let r = log_data[idx];
                let g = log_data[idx + 1];
                let b = log_data[idx + 2];

                if r.is_finite() {
                    r_vals.push(r);
                }
                if g.is_finite() {
                    g_vals.push(g);
                }
                if b.is_finite() {
                    b_vals.push(b);
                }
            }
        }
    }

    let get_bounds = |mut vals: Vec<f32>| -> ChannelBounds {
        if vals.is_empty() {
            return ChannelBounds { min: 0.0, max: 1.0 };
        }

        vals.sort_by(|a, b| a.partial_cmp(b).unwrap_or(Ordering::Equal));

        let len = vals.len() as f32;

        let min_idx = (len * clip_black.clamp(0.0, 0.05)) as usize;
        let max_idx = (len * clip_white.clamp(0.95, 1.0)) as usize;

        let min = vals[min_idx.min(vals.len().saturating_sub(1))];
        let max = vals[max_idx.min(vals.len().saturating_sub(1))];

        let safe_max = if max <= min + 0.0001 { min + 1.0 } else { max };

        ChannelBounds { min, max: safe_max }
    };

    [get_bounds(r_vals), get_bounds(g_vals), get_bounds(b_vals)]
}

/// The film maths (densities, bounds, curves) predates upstream's Rec.2020
/// working space and stores per-frame bounds measured in sRGB primaries, so it
/// keeps running there: decoded working-space pixels are moved to sRGB
/// primaries first and back afterwards. `is_linear` is true for RAW decodes
/// (linear light) and false for everything else (sRGB-transfer encoded); the
/// encoding is preserved both ways, exactly as before upstream v1.7.
fn to_film_space(image: &DynamicImage, is_linear: bool) -> DynamicImage {
    convert_primaries(image, is_linear, working_to_srgb())
}

fn from_film_space(image: &DynamicImage, is_linear: bool) -> DynamicImage {
    convert_primaries(image, is_linear, srgb_to_working())
}

fn convert_primaries(image: &DynamicImage, is_linear: bool, matrix: glam::Mat3) -> DynamicImage {
    let transfer = srgb_transfer();
    let mut rgb = image.to_rgb32f();
    let pixels: &mut [f32] = rgb.as_mut();
    pixels.par_chunks_exact_mut(3).for_each(|px| {
        let input = [px[0], px[1], px[2]];
        let out = if is_linear {
            (matrix * Vec3::from_array(input)).to_array()
        } else {
            (matrix * Vec3::from_array(input.map(|c| transfer.decode(c.max(0.0)))))
                .to_array()
                .map(|c| transfer.encode(c.max(0.0)))
        };
        px.copy_from_slice(&out);
    });
    DynamicImage::ImageRgb32F(rgb)
}

fn run_pipeline(
    input: &DynamicImage,
    params: &NegativeConversionParams,
    override_bounds: Option<[ChannelBounds; 3]>,
) -> DynamicImage {
    let rgb = input.to_rgb32f();
    let (width, height) = rgb.dimensions();
    let raw_pixels = rgb.as_raw();

    let log_pixels: Vec<f32> = raw_pixels
        .par_iter()
        .map(|&v| -v.clamp(1e-6, 1.0).log10())
        .collect();

    let bounds = if let Some(b) = override_bounds {
        b
    } else {
        analyze_bounds(
            &log_pixels,
            width as usize,
            height as usize,
            DEFAULT_CLIP_BLACK,
            DEFAULT_CLIP_WHITE,
        )
    };

    let mut out_buffer = vec![0.0f32; raw_pixels.len()];

    let k = 4.0 * params.contrast.max(0.1);
    let x0 = 0.6 - (params.exposure * 0.25);
    let gamma_inv = 1.0 / 2.2;

    let y0 = 1.0 / (1.0 + (k * x0).exp());
    let y1 = 1.0 / (1.0 + (-k * (1.0 - x0)).exp());
    let scale = 1.0 / (y1 - y0);

    out_buffer
        .par_chunks_mut(3)
        .enumerate()
        .for_each(|(i, out_pixel)| {
            let idx = i * 3;

            let mut n_r = (log_pixels[idx] - bounds[0].min) / (bounds[0].max - bounds[0].min);
            let mut n_g = (log_pixels[idx + 1] - bounds[1].min) / (bounds[1].max - bounds[1].min);
            let mut n_b = (log_pixels[idx + 2] - bounds[2].min) / (bounds[2].max - bounds[2].min);

            n_r = n_r.max(0.0) * params.red_weight;
            n_g = n_g.max(0.0) * params.green_weight;
            n_b = n_b.max(0.0) * params.blue_weight;

            let apply_curve = |x: f32| -> f32 {
                let sigmoid = 1.0 / (1.0 + (-k * (x - x0)).exp());
                let s_norm = (sigmoid - y0) * scale;
                s_norm.clamp(0.0, 1.0)
            };

            let mut r = apply_curve(n_r);
            let mut g = apply_curve(n_g);
            let mut b = apply_curve(n_b);

            let luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            let max_ch = r.max(g).max(b);

            if max_ch > 0.9 {
                let overflow = ((max_ch - 0.9) * 10.0).clamp(0.0, 1.0);
                let sat_reduction = overflow * overflow;

                r = r + (luma - r) * sat_reduction;
                g = g + (luma - g) * sat_reduction;
                b = b + (luma - b) * sat_reduction;
            }

            out_pixel[0] = r.clamp(0.0, 1.0).powf(gamma_inv);
            out_pixel[1] = g.clamp(0.0, 1.0).powf(gamma_inv);
            out_pixel[2] = b.clamp(0.0, 1.0).powf(gamma_inv);
        });

    let out_img = Rgb32FImage::from_vec(width, height, out_buffer).unwrap();
    DynamicImage::ImageRgb32F(out_img)
}

fn stored_negative(
    adjustments: &serde_json::Value,
) -> Option<(NegativeConversionParams, [ChannelBounds; 3])> {
    let nc = adjustments.get("negativeConversion")?;
    if !nc.get("enabled").and_then(|e| e.as_bool()).unwrap_or(false) {
        return None;
    }
    let get = |k: &str, d: f32| {
        nc.get(k)
            .and_then(|v| v.as_f64())
            .map(|v| v as f32)
            .unwrap_or(d)
    };
    let params = NegativeConversionParams {
        red_weight: get("redWeight", 1.0),
        green_weight: get("greenWeight", 1.0),
        blue_weight: get("blueWeight", 1.0),
        exposure: get("exposure", 0.0),
        contrast: get("contrast", 1.0),
    };
    let arr = nc.get("bounds")?.as_array()?;
    if arr.len() != 3 {
        return None;
    }
    let mut bounds = [ChannelBounds { min: 0.0, max: 1.0 }; 3];
    for (i, b) in bounds.iter_mut().enumerate() {
        let pair = arr[i].as_array()?;
        b.min = pair.first()?.as_f64()? as f32;
        b.max = pair.get(1)?.as_f64()? as f32;
    }
    Some((params, bounds))
}

/// Invert a flagged negative to a positive on load; a no-op for normal images.
pub fn maybe_apply_negative(image: DynamicImage, real_path: &str) -> DynamicImage {
    let sidecar = crate::metadata::sidecar::get_primary_sidecar_path(Path::new(real_path));
    if !sidecar.exists() {
        return image;
    }
    let meta = crate::metadata::sidecar::load_sidecar(&sidecar);
    match stored_negative(&meta.adjustments) {
        Some((params, bounds)) => {
            let is_linear = is_raw_file(real_path);
            let positive = run_pipeline(&to_film_space(&image, is_linear), &params, Some(bounds));
            from_film_space(&positive, is_linear)
        }
        None => image,
    }
}

/// Positive render with caller-supplied params and bounds (scanner path: bounds
/// come from the detected film-frame region, exposure from the auto anchor).
pub fn positive_with(
    image: &DynamicImage,
    params: &NegativeConversionParams,
    bounds: [ChannelBounds; 3],
) -> DynamicImage {
    run_pipeline(image, params, Some(bounds))
}

pub fn analyze_bounds_for(image: &DynamicImage) -> [ChannelBounds; 3] {
    analyze_bounds_for_clipped(image, DEFAULT_CLIP_BLACK, DEFAULT_CLIP_WHITE)
}

pub fn analyze_bounds_for_clipped(
    image: &DynamicImage,
    clip_black: f32,
    clip_white: f32,
) -> [ChannelBounds; 3] {
    let ref_img = downscale_f32_image(image, 1080, 1080);
    let ref_rgb = ref_img.to_rgb32f();
    let (w, h) = ref_rgb.dimensions();
    let log_pixels: Vec<f32> = ref_rgb
        .as_raw()
        .par_iter()
        .map(|&v| -v.clamp(1e-6, 1.0).log10())
        .collect();
    analyze_bounds(&log_pixels, w as usize, h as usize, clip_black, clip_white)
}

/// The base image changed; drop cached decodes/previews so the new render is used.
fn clear_decode_caches(state: &AppState) {
    if let Ok(mut c) = state.decoded_image_cache.lock() {
        c.clear();
    }
    for target in crate::app::state::PreviewTarget::ALL {
        crate::render::cache_utils::clear_preview_slot(state, target);
    }
    crate::render::cache_utils::clear_preview_stage_caches(state);
    if let Ok(mut c) = state.full_warped_cache.lock() {
        *c = None;
    }
}

/// Merge tuning params (and optional clip percentiles) into an existing
/// `negativeConversion` sidecar object, preserving whatever bounds are stored.
fn merge_params_into(
    nc: &mut serde_json::Value,
    params: &NegativeConversionParams,
    clip: Option<(f32, f32)>,
) {
    nc["redWeight"] = params.red_weight.into();
    nc["greenWeight"] = params.green_weight.into();
    nc["blueWeight"] = params.blue_weight.into();
    nc["exposure"] = params.exposure.into();
    nc["contrast"] = params.contrast.into();
    if let Some((black, white)) = clip {
        nc["clipBlack"] = black.into();
        nc["clipWhite"] = white.into();
    }
}

fn bounds_json(bounds: &[ChannelBounds; 3]) -> serde_json::Value {
    serde_json::json!([
        [bounds[0].min, bounds[0].max],
        [bounds[1].min, bounds[1].max],
        [bounds[2].min, bounds[2].max],
    ])
}

fn load_raw_for(real_path: &str, handle: &AppHandle) -> Result<DynamicImage, String> {
    let settings = load_settings(handle.clone()).unwrap_or_default();
    match read_file_mapped(Path::new(real_path)) {
        Ok(mmap) => load_base_image_raw(&mmap, real_path, false, &settings, None),
        Err(_) => {
            let bytes = fs::read(real_path).map_err(|e| e.to_string())?;
            load_base_image_raw(&bytes, real_path, false, &settings, None)
        }
    }
    .map(|image| to_film_space(&image, is_raw_file(real_path)))
    .map_err(|e| e.to_string())
}

/// Update the tuning parameters of already-converted negatives. Bounds are
/// preserved per image; they are recomputed only when clip percentiles are
/// supplied (the one param that lives inside the bounds analysis).
#[tauri::command]
pub async fn update_negative_conversion(
    paths: Vec<String>,
    params: NegativeConversionParams,
    black_point: Option<f32>,
    white_point: Option<f32>,
    regen_thumbnails: bool,
    state: tauri::State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<Vec<String>, String> {
    let handle = app_handle.clone();
    let results = tokio::task::spawn_blocking(move || -> Result<Vec<String>, String> {
        let mut results = Vec::new();
        for (i, path_str) in paths.iter().enumerate() {
            let _ = handle.emit(
                "negative-batch-progress",
                serde_json::json!({ "current": i + 1, "total": paths.len(), "path": path_str }),
            );

            let (source_path, _) = parse_virtual_path(path_str);
            let sidecar = crate::metadata::sidecar::get_primary_sidecar_path(&source_path);
            let mut meta = crate::metadata::sidecar::load_sidecar(&sidecar);
            let enabled = meta
                .adjustments
                .get("negativeConversion")
                .and_then(|nc| nc.get("enabled"))
                .and_then(|e| e.as_bool())
                .unwrap_or(false);
            if !enabled {
                continue; // not a converted negative — nothing to tune
            }

            let clip = match (black_point, white_point) {
                (Some(b), Some(w)) => Some((b, w)),
                _ => None,
            };
            if let Some((black, white)) = clip {
                let real_path = source_path.to_string_lossy().to_string();
                let img = load_raw_for(&real_path, &handle)?;
                let bounds = analyze_bounds_for_clipped(&img, black, white);
                meta.adjustments["negativeConversion"]["bounds"] = bounds_json(&bounds);
            }
            merge_params_into(&mut meta.adjustments["negativeConversion"], &params, clip);

            let json = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;
            fs::write(&sidecar, json).map_err(|e| e.to_string())?;
            results.push(path_str.clone());
        }
        Ok(results)
    })
    .await
    .map_err(|e| e.to_string())??;

    clear_decode_caches(&state);

    if regen_thumbnails && !results.is_empty() {
        let regen_paths = results.clone();
        let regen_handle = app_handle.clone();
        tauri::async_runtime::spawn_blocking(move || {
            crate::library::thumbnails::regenerate_thumbnails_for_paths(&regen_paths, &regen_handle);
        });
    }

    let _ = app_handle.emit("negatives-converted", &results);
    Ok(results)
}

/// Small gamma-lifted JPEG of the *unconverted* negative, so the film-base
/// eyedropper has the raw orange rebate to click on (the editor view shows the
/// converted positive, usually cropped past the rebate).
#[tauri::command]
pub async fn get_negative_raw_preview(path: String, app_handle: AppHandle) -> Result<String, String> {
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        use base64::{engine::general_purpose::STANDARD, Engine};
        let (source_path, _) = parse_virtual_path(&path);
        let real_path = source_path.to_string_lossy().to_string();
        let img = load_raw_for(&real_path, &app_handle)?;
        let mut rgb = img.thumbnail(1200, 1200).to_rgb32f();
        for p in rgb.pixels_mut() {
            for c in 0..3 {
                p[c] = p[c].clamp(0.0, 1.0).powf(1.0 / 2.2);
            }
        }
        let rgb8 = DynamicImage::ImageRgb32F(rgb).to_rgb8();
        let mut jpeg = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, 85)
            .encode_image(&rgb8)
            .map_err(|e| e.to_string())?;
        Ok(format!("data:image/jpeg;base64,{}", STANDARD.encode(&jpeg)))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Pin the conversion's film-base (per-channel bounds min) to a clicked point
/// on the raw negative — the library-image counterpart of the scanner's
/// film-base eyedropper. `x`/`y` are normalized coords in raw image space.
#[tauri::command]
pub async fn set_negative_film_base(
    path: String,
    x: f32,
    y: f32,
    state: tauri::State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<(), String> {
    let handle = app_handle.clone();
    tokio::task::spawn_blocking(move || -> Result<(), String> {
        let (source_path, _) = parse_virtual_path(&path);
        let sidecar = crate::metadata::sidecar::get_primary_sidecar_path(&source_path);
        let mut meta = crate::metadata::sidecar::load_sidecar(&sidecar);
        let enabled = meta
            .adjustments
            .get("negativeConversion")
            .and_then(|nc| nc.get("enabled"))
            .and_then(|e| e.as_bool())
            .unwrap_or(false);
        if !enabled {
            return Err("Negative conversion is not enabled for this image".into());
        }

        let real_path = source_path.to_string_lossy().to_string();
        let img = load_raw_for(&real_path, &handle)?;
        let base = crate::integrations::scanning::sample_base_density(&img, x, y, 0);

        // Keep the stored white point; pin each channel's base to the sample,
        // guarding the divisor stays positive (same guard as the scanner path).
        let mut bounds = match stored_negative(&meta.adjustments) {
            Some((_, b)) => b,
            None => analyze_bounds_for(&img),
        };
        for c in 0..3 {
            bounds[c].min = base[c];
            if bounds[c].max <= bounds[c].min + 0.05 {
                bounds[c].max = bounds[c].min + 0.5;
            }
        }
        meta.adjustments["negativeConversion"]["bounds"] = bounds_json(&bounds);

        let json = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;
        fs::write(&sidecar, json).map_err(|e| e.to_string())?;
        Ok(())
    })
    .await
    .map_err(|e| e.to_string())??;

    clear_decode_caches(&state);
    Ok(())
}

/// Turn the in-library negative conversion on (`enabled = true`, stores auto-bounds in
/// the sidecar) or off (`enabled = false`, removes it) for the given raws.
#[tauri::command]
pub async fn set_negative_conversion(
    paths: Vec<String>,
    enabled: bool,
    state: tauri::State<'_, AppState>,
    app_handle: AppHandle,
) -> Result<Vec<String>, String> {
    let handle = app_handle.clone();
    let results = tokio::task::spawn_blocking(move || -> Result<Vec<String>, String> {
        let mut results = Vec::new();

        for (i, path_str) in paths.iter().enumerate() {
            let _ = handle.emit(
                "negative-batch-progress",
                serde_json::json!({ "current": i + 1, "total": paths.len(), "path": path_str }),
            );

            let (source_path, _) = parse_virtual_path(path_str);
            let sidecar = crate::metadata::sidecar::get_primary_sidecar_path(&source_path);
            let mut meta = crate::metadata::sidecar::load_sidecar(&sidecar);
            if !meta.adjustments.is_object() {
                meta.adjustments = serde_json::json!({});
            }

            if enabled {
                let real_path = source_path.to_string_lossy().to_string();
                let img = load_raw_for(&real_path, &handle)?;
                let bounds = analyze_bounds_for(&img);
                meta.adjustments["negativeConversion"] = serde_json::json!({
                    "enabled": true,
                    "bounds": bounds_json(&bounds),
                });
            } else if let Some(obj) = meta.adjustments.as_object_mut() {
                obj.remove("negativeConversion");
            }

            let json = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;
            fs::write(&sidecar, json).map_err(|e| e.to_string())?;
            results.push(path_str.clone());
        }

        Ok(results)
    })
    .await
    .map_err(|e| e.to_string())??;

    clear_decode_caches(&state);

    // Thumbnails don't refresh from a sidecar edit on their own — regenerate off-thread.
    let regen_paths = results.clone();
    let regen_handle = app_handle.clone();
    tauri::async_runtime::spawn_blocking(move || {
        crate::library::thumbnails::regenerate_thumbnails_for_paths(&regen_paths, &regen_handle);
    });

    let _ = app_handle.emit("negatives-converted", &results);

    Ok(results)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_negative_reads_the_written_shape() {
        let adjustments = serde_json::json!({
            "exposure": 0.3, // an unrelated adjustment coexists in the sidecar
            "negativeConversion": {
                "enabled": true,
                "redWeight": 1.2, "greenWeight": 1.0, "blueWeight": 0.9,
                "exposure": 0.5, "contrast": 1.3,
                "bounds": [[0.1, 0.8], [0.2, 0.9], [0.15, 0.85]],
            }
        });
        let (params, bounds) = stored_negative(&adjustments).expect("enabled conversion parses");
        assert!((params.red_weight - 1.2).abs() < 1e-6);
        assert!((params.blue_weight - 0.9).abs() < 1e-6);
        assert!((params.contrast - 1.3).abs() < 1e-6);
        assert!((bounds[0].min - 0.1).abs() < 1e-6);
        assert!((bounds[2].max - 0.85).abs() < 1e-6);

        // Absent or disabled → no-op on load.
        assert!(stored_negative(&serde_json::json!({})).is_none());
        assert!(
            stored_negative(&serde_json::json!({ "negativeConversion": { "enabled": false } }))
                .is_none()
        );
    }

    #[test]
    fn merge_params_preserves_bounds_and_old_sidecars_still_parse() {
        // The enable-only shape written by set_negative_conversion (old scans).
        let mut adjustments = serde_json::json!({
            "negativeConversion": {
                "enabled": true,
                "bounds": [[0.1, 0.8], [0.2, 0.9], [0.15, 0.85]],
            }
        });
        // Params default when absent — old sidecars convert identically.
        let (params, _) = stored_negative(&adjustments).expect("enable-only shape parses");
        assert!((params.red_weight - 1.0).abs() < 1e-6);
        assert!((params.exposure - 0.0).abs() < 1e-6);

        // Merging tuning params must not touch the stored bounds.
        let tuned = NegativeConversionParams {
            red_weight: 1.1,
            green_weight: 0.95,
            blue_weight: 1.05,
            exposure: -0.3,
            contrast: 1.4,
        };
        merge_params_into(
            &mut adjustments["negativeConversion"],
            &tuned,
            Some((0.002, 0.995)),
        );
        let (params, bounds) = stored_negative(&adjustments).expect("merged shape parses");
        assert!((params.red_weight - 1.1).abs() < 1e-6);
        assert!((params.exposure + 0.3).abs() < 1e-6);
        assert!((params.contrast - 1.4).abs() < 1e-6);
        assert!((bounds[0].min - 0.1).abs() < 1e-6, "bounds preserved");
        assert!((bounds[2].max - 0.85).abs() < 1e-6, "bounds preserved");
        let nc = &adjustments["negativeConversion"];
        assert!((nc["clipBlack"].as_f64().unwrap() - 0.002).abs() < 1e-9);
        assert_eq!(nc["enabled"], serde_json::json!(true));
    }

    #[test]
    fn camel_case_params_deserialize_from_frontend_shape() {
        let params: NegativeConversionParams = serde_json::from_value(serde_json::json!({
            "redWeight": 1.2, "greenWeight": 1.0, "blueWeight": 0.9,
            "exposure": 0.5, "contrast": 1.3,
        }))
        .expect("camelCase wire shape");
        assert!((params.red_weight - 1.2).abs() < 1e-6);
        // Partial payloads fall back to defaults.
        let partial: NegativeConversionParams =
            serde_json::from_value(serde_json::json!({ "exposure": 0.25 })).unwrap();
        assert!((partial.red_weight - 1.0).abs() < 1e-6);
        assert!((partial.exposure - 0.25).abs() < 1e-6);
    }
}
