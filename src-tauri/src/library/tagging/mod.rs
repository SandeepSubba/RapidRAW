pub mod candidates;
pub mod hierarchy;

use anyhow::Result;
use image::{DynamicImage, imageops::FilterType};
use ndarray::{Array, Axis, Ix2};
use ort::value::Tensor;
use std::collections::HashSet;
use std::sync::Mutex;
use ort::session::Session;
use std::path::Path;
use walkdir::WalkDir;

use crate::ai::models::ClipModels;
use crate::catalog::keywords::{Moves, clean_name, path_key, rewrite_lists};
use crate::library::sidecars::update_metadata_for_paths;
const CLIP_INPUT_SIZE: usize = 224;

fn preprocess_clip_image(image: &DynamicImage) -> Array<f32, ndarray::Dim<[usize; 4]>> {
    let input_size = CLIP_INPUT_SIZE as u32;
    let resized = image.resize_to_fill(input_size, input_size, FilterType::Triangle);
    let rgb_image = resized.to_rgb8();

    let mean = [0.48145466, 0.4578275, 0.40821073];
    let std = [0.26862954, 0.261_302_6, 0.275_777_1];

    let mut array = Array::zeros((1, 3, input_size as usize, input_size as usize));
    for (x, y, pixel) in rgb_image.enumerate_pixels() {
        array[[0, 0, y as usize, x as usize]] = (pixel[0] as f32 / 255.0 - mean[0]) / std[0];
        array[[0, 1, y as usize, x as usize]] = (pixel[1] as f32 / 255.0 - mean[1]) / std[1];
        array[[0, 2, y as usize, x as usize]] = (pixel[2] as f32 / 255.0 - mean[2]) / std[2];
    }
    array
}

/// Run CLIP as a zero-shot classifier over `prompts` (fork; import culling). CLIP's
/// logits are 100 × the cosine of the normalised embeddings, so this softmax gives the
/// probabilities the combined model's `logits_per_image` used to, on top of upstream's
/// `clip_embeddings`.
fn clip_prompt_probs(image: &DynamicImage, clip: &ClipModels, prompts: &[&str]) -> Result<Vec<f32>> {
    let texts: Vec<String> = prompts.iter().map(|s| s.to_string()).collect();
    let (image_embed, text_embeds) = clip_embeddings(clip, Some(image), &texts)?;
    let logits: Vec<f32> = text_embeds
        .iter()
        .map(|t| 100.0 * t.iter().zip(&image_embed).map(|(a, b)| a * b).sum::<f32>())
        .collect();
    let max = logits.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let exps: Vec<f32> = logits.iter().map(|l| (l - max).exp()).collect();
    let sum: f32 = exps.iter().sum();
    Ok(if sum > 0.0 {
        exps.iter().map(|e| e / sum).collect()
    } else {
        vec![0.0; exps.len()]
    })
}

/// CLIP zero-shot aesthetic/composition score in [0,1] for non-people photos (landscape,
/// product, food, still life) — how well-composed/lit/appealing the frame looks. Coarse, but
/// it adds a composition cue that pure sharpness/exposure can't capture. Reuses the bundled
/// CLIP model.
pub fn clip_aesthetic(
    image: &DynamicImage,
    clip: &ClipModels,
) -> Result<f32> {
    const PROMPTS: [&str; 2] = [
        "a sharp, well-composed, well-lit, appealing photograph",
        "a blurry, poorly composed, badly lit, dull photograph",
    ];
    let probs = clip_prompt_probs(image, clip, &PROMPTS)?;
    Ok(probs[0].clamp(0.0, 1.0))
}

/// Interpretable per-photo people cues, each in [0,1], aggregated over the detected faces.
/// These feed both the default people score and the "learn from my picks" model.
#[derive(Clone, Copy, Debug)]
pub struct FaceCues {
    pub face_sharp: f32, // mean per-face sharpness (focus on the subjects)
    pub eye_sharp: f32,  // mean per-face sharpness at the sharper eye (where focus belongs)
    pub face_light: f32, // mean per-face exposure: 1 = well lit, 0 = in deep shadow / blown
    pub look_mean: f32,  // mean P(looking at camera)
    pub look_worst: f32, // worst single face's P(looking at camera)
    pub expr_mean: f32,  // mean P(smiling) — expression
    pub eyes_worst: f32, // worst single face's P(eyes open)
}

/// Detects every face and grades each *cropped face* with one CLIP softmax, returning
/// interpretable cues (looking-at-camera, expression, eyes-open, face sharpness) aggregated
/// across faces — `*_worst` keeps the single worst face so one blinker/looker-away demotes
/// the frame. Returns `None` when no faces are detected (caller falls back to technical).
///
/// Faces are found and read by CLIP on `image` (the 1920px working copy); focus and light
/// are measured on the same faces in `full` (full size), where a missed eye still shows.
pub fn score_faces(
    image: &DynamicImage,
    full: &DynamicImage,
    face_session: &Mutex<Session>,
    clip: &ClipModels,
) -> Result<Option<FaceCues>> {
    // One CLIP softmax per face over five states. Index meanings:
    // 0 smiling+camera · 1 neutral+camera · 2 eyes-closed · 3 looking-away · 4 frowning.
    const FACE_PROMPTS: [&str; 5] = [
        "a close-up photo of a smiling happy face looking at the camera",
        "a close-up photo of a face looking at the camera with a neutral expression",
        "a close-up photo of a face with closed eyes, blinking",
        "a close-up photo of a face turned away from the camera",
        "a close-up photo of an unhappy frowning face",
    ];
    const MAX_FACES: usize = 8; // cap work on big group shots; largest faces first

    let faces = crate::ai::models::run_face_detection(image, face_session)?;
    if faces.is_empty() {
        return Ok(None);
    }

    let (iw, ih) = (image.width() as f32, image.height() as f32);
    let k = full.width() as f32 / iw; // working-copy → full-size coordinates
    let mut look: Vec<f32> = Vec::new();
    let mut expr: Vec<f32> = Vec::new();
    let mut eyes_open: Vec<f32> = Vec::new();
    let mut sharp: Vec<f32> = Vec::new();
    let mut eye_sharp: Vec<f32> = Vec::new();
    let mut light: Vec<f32> = Vec::new();
    for f in faces.iter().take(MAX_FACES) {
        // Expand the box ~30% so brows/eyes/mouth aren't clipped, then crop from full-res.
        let (bw, bh) = (f.x2 - f.x1, f.y2 - f.y1);
        let x1 = (f.x1 - bw * 0.3).max(0.0);
        let y1 = (f.y1 - bh * 0.3).max(0.0);
        let x2 = (f.x2 + bw * 0.3).min(iw);
        let y2 = (f.y2 + bh * 0.3).min(ih);
        if x2 <= x1 + 4.0 || y2 <= y1 + 4.0 {
            continue;
        }
        let crop = image.crop_imm(x1 as u32, y1 as u32, (x2 - x1) as u32, (y2 - y1) as u32);
        let p = clip_prompt_probs(&crop, clip, &FACE_PROMPTS)?;
        look.push((p[0] + p[1]).clamp(0.0, 1.0)); // smiling-at-camera + neutral-at-camera
        expr.push(p[0].clamp(0.0, 1.0)); // smiling
        eyes_open.push((1.0 - p[2]).clamp(0.0, 1.0)); // not eyes-closed

        // Focus on the full-size face (not the expanded crop: background bokeh or a sharp
        // collar shouldn't count), normalized to a fixed size so faces compare.
        let face_full = crate::library::culling::region_sharpness(full, f.x1 * k, f.y1 * k, bw * k, bh * k, 256);
        let face_s = face_full.unwrap_or_else(|| crate::library::culling::normalized_sharpness_of(&crop));
        sharp.push(face_s);
        // The sharper eye: photographers focus on the near eye, so one soft eye is fine.
        // Patch = half the eye distance around each eye landmark.
        let [eye_r, eye_l, ..] = f.landmarks;
        let d = (((eye_l.0 - eye_r.0).powi(2) + (eye_l.1 - eye_r.1).powi(2)).sqrt()) * k;
        let eye = if d >= 12.0 {
            [eye_r, eye_l]
                .iter()
                .filter_map(|&(ex, ey)| {
                    crate::library::culling::region_sharpness(full, ex * k - d * 0.25, ey * k - d * 0.25, d * 0.5, d * 0.5, 96)
                })
                .fold(None, |a: Option<f32>, v| Some(a.map_or(v, |a| a.max(v))))
        } else {
            None // eyes too small to measure — the face's focus stands in
        };
        eye_sharp.push(eye.unwrap_or(face_s));
        light.push(crate::library::culling::face_exposure(full, f.x1 * k, f.y1 * k, bw * k, bh * k).unwrap_or(0.5) as f32);
    }
    if look.is_empty() {
        return Ok(None);
    }

    let mean = |v: &[f32]| v.iter().sum::<f32>() / v.len() as f32;
    let min = |v: &[f32]| v.iter().cloned().fold(f32::INFINITY, f32::min);
    Ok(Some(FaceCues {
        face_sharp: mean(&sharp).clamp(0.0, 1.0),
        eye_sharp: mean(&eye_sharp).clamp(0.0, 1.0),
        face_light: mean(&light).clamp(0.0, 1.0),
        look_mean: mean(&look),
        look_worst: min(&look),
        expr_mean: mean(&expr),
        eyes_worst: min(&eyes_open),
    }))
}

pub fn clip_embeddings(
    clip: &ClipModels,
    image: Option<&DynamicImage>,
    texts: &[String],
) -> Result<(Vec<f32>, Vec<Vec<f32>>)> {
    let image_input = match image {
        Some(image) => preprocess_clip_image(image),
        None => Array::zeros((1, 3, CLIP_INPUT_SIZE, CLIP_INPUT_SIZE)),
    };
    let text_inputs: Vec<String> = if texts.is_empty() {
        vec!["a photo".to_string()]
    } else {
        texts.to_vec()
    };

    let encodings = clip
        .tokenizer
        .encode_batch(text_inputs.clone(), true)
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;

    let max_len = encodings
        .iter()
        .map(|e| e.get_ids().len())
        .max()
        .unwrap_or(0);

    let mut ids_data = Vec::new();
    let mut mask_data = Vec::new();
    for encoding in encodings {
        let mut ids = encoding
            .get_ids()
            .iter()
            .map(|&i| i as i64)
            .collect::<Vec<_>>();
        let mut mask = encoding
            .get_attention_mask()
            .iter()
            .map(|&m| m as i64)
            .collect::<Vec<_>>();
        ids.resize(max_len, 0);
        mask.resize(max_len, 0);
        ids_data.extend_from_slice(&ids);
        mask_data.extend_from_slice(&mask);
    }

    let ids_array = Array::from_shape_vec((text_inputs.len(), max_len), ids_data)?;
    let mask_array = Array::from_shape_vec((text_inputs.len(), max_len), mask_data)?;

    let image_val = Tensor::from_array(image_input.into_dyn().as_standard_layout().into_owned())?;
    let ids_val = Tensor::from_array(ids_array.into_dyn().as_standard_layout().into_owned())?;
    let mask_val = Tensor::from_array(mask_array.into_dyn().as_standard_layout().into_owned())?;

    let (image_embeds, text_embeds) = clip.model.lock().unwrap().run(|session| {
        let outputs = session.run(ort::inputs![&ids_val, &image_val, &mask_val])?;
        let embeds = |name: &str| -> Result<Array<f32, Ix2>> {
            Ok(outputs[name]
                .try_extract_array::<f32>()?
                .to_owned()
                .into_dimensionality::<Ix2>()?)
        };
        Ok((embeds("image_embeds")?, embeds("text_embeds")?))
    })?;

    let image_embed = normalized(image_embeds.row(0).iter().copied());
    let text_embeds = if texts.is_empty() {
        Vec::new()
    } else {
        text_embeds
            .axis_iter(Axis(0))
            .map(|row| normalized(row.iter().copied()))
            .collect()
    };
    Ok((image_embed, text_embeds))
}

fn normalized(values: impl Iterator<Item = f32>) -> Vec<f32> {
    let values: Vec<f32> = values.collect();
    let norm = values.iter().map(|v| v * v).sum::<f32>().sqrt();
    if norm > 0.0 {
        values.iter().map(|v| v / norm).collect()
    } else {
        values
    }
}

fn normalize_keywords(keywords: Vec<Vec<String>>) -> Vec<Vec<String>> {
    let mut normalized: Vec<Vec<String>> = Vec::new();
    for keyword in keywords {
        let path: Vec<String> = keyword.iter().filter_map(|name| clean_name(name)).collect();
        if !path.is_empty() && !normalized.iter().any(|p| path_key(p) == path_key(&path)) {
            normalized.push(path);
        }
    }
    normalized
}

#[tauri::command]
pub fn add_keywords_for_paths(
    paths: Vec<String>,
    keywords: Vec<Vec<String>>,
    from_ai: Option<bool>,
) -> Result<(), String> {
    let keywords = normalize_keywords(keywords);
    let keys: HashSet<String> = keywords.iter().map(|k| path_key(k)).collect();
    let from_ai = from_ai.unwrap_or(false);
    update_metadata_for_paths(&paths, |metadata| {
        let meta = &mut metadata.meta;
        let present: HashSet<String> = meta.keywords.iter().map(|k| path_key(k)).collect();
        let fresh: Vec<Vec<String>> = keywords
            .iter()
            .filter(|keyword| !present.contains(&path_key(keyword)))
            .cloned()
            .collect();
        if from_ai {
            rewrite_lists(
                &mut meta.keywords,
                &mut meta.from_ai,
                &Moves::default(),
                &[],
                &fresh,
            );
        } else {
            meta.keywords.extend(fresh);
            meta.from_ai
                .retain(|keyword| !keys.contains(&path_key(keyword)));
        }
    })?;
    crate::catalog::keywords::note_added(keywords);
    Ok(())
}

#[tauri::command]
pub fn remove_keywords_for_paths(
    paths: Vec<String>,
    keywords: Vec<Vec<String>>,
) -> Result<(), String> {
    let keywords = normalize_keywords(keywords);
    let keys: HashSet<String> = keywords.iter().map(|k| path_key(k)).collect();
    update_metadata_for_paths(&paths, |metadata| {
        metadata
            .meta
            .keywords
            .retain(|keyword| !keys.contains(&path_key(keyword)));
        metadata
            .meta
            .from_ai
            .retain(|keyword| !keys.contains(&path_key(keyword)));
    })?;
    crate::catalog::changed("keywords");
    Ok(())
}

fn retain_tags_under(
    root_path: &str,
    keep: impl Fn(&crate::metadata::sidecar::Meta, &Vec<String>) -> bool,
) -> Result<usize, String> {
    if !Path::new(root_path).exists() {
        return Err(format!("Root path does not exist: {}", root_path));
    }

    let mut updated_count = 0;
    let walker = WalkDir::new(root_path)
        .into_iter()
        .filter_map(|e| e.ok())
        .map(|entry| entry.into_path())
        .filter(|path| {
            path.is_file() && path.extension().and_then(|s| s.to_str()) == Some("rrdata")
        })
        .filter_map(|path| {
            let name = path.file_name()?.to_string_lossy().into_owned();
            let (source_name, _) = crate::library::sidecars::parse_sidecar_name(&name)?;
            let source = path.with_file_name(source_name);
            Some((path, source))
        });

    for (path, source_path) in walker {
        let path = path.as_path();

        let loaded = crate::metadata::sidecar::load_sidecar(path);
        let removable: Vec<Vec<String>> = loaded
            .meta
            .keywords
            .iter()
            .filter(|keyword| !keep(&loaded.meta, keyword))
            .cloned()
            .collect();
        if removable.is_empty() {
            continue;
        }

        let updated = crate::metadata::sidecar::update_sidecar(path, &source_path, |metadata| {
            let meta = metadata.meta.clone();
            metadata
                .meta
                .keywords
                .retain(|keyword| keep(&meta, keyword));
            let keywords = metadata.meta.keywords.clone();
            metadata.meta.from_ai.retain(|path| keywords.contains(path));
        });
        if updated.is_ok() {
            updated_count += 1;
        }
    }
    if updated_count > 0 {
        crate::catalog::changed("keywords");
    }
    Ok(updated_count)
}

#[tauri::command]
pub fn clear_ai_tags(root_path: String) -> Result<usize, String> {
    retain_tags_under(&root_path, |meta, keyword| !meta.from_ai.contains(keyword))
}

#[tauri::command]
pub fn clear_all_tags(root_path: String) -> Result<usize, String> {
    retain_tags_under(&root_path, |_, _| false)
}
