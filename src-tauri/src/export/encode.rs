use crate::export::gain_map;
use crate::export::settings::{ExportSettings, HdrOutput, TiffBitDepth};
use crate::metadata::tiff_metadata::{TiffSamples, encode_tiff_with_metadata};
use crate::metadata::{exif_processing, export_metadata};
use crate::render::color_space::OutputColorSpace;
use crate::render::hdr::REFERENCE_WHITE_NITS;
use image::codecs::png::PngEncoder;
use image::{DynamicImage, GenericImageView, ImageEncoder};
use jxl_encoder::{
    CIExy, ColorEncoding, CustomPrimaries, ImageMetadata, LosslessConfig, LossyConfig, PixelLayout,
    Primaries, TransferFunction,
    api::{calibrated_jxl_quality, quality_to_distance},
};
use rayon::prelude::*;
use std::fs;
use std::io::Cursor;
use std::path::Path;
use std::time::UNIX_EPOCH;

pub fn set_timestamps_from_exif(src: &Path, dst: &Path) {
    let capture_dt = exif_processing::get_creation_date_from_path(src);

    if capture_dt.timestamp() <= 0 {
        let now = std::time::SystemTime::now();
        let times = fs::FileTimes::new().set_modified(now).set_accessed(now);
        if let Err(e) = fs::set_times(dst, times) {
            log::warn!("Could not set timestamps on '{}': {}", dst.display(), e);
        }
        return;
    }

    let ft = UNIX_EPOCH
        + std::time::Duration::new(
            capture_dt.timestamp() as u64,
            capture_dt.timestamp_subsec_nanos(),
        );
    let times = fs::FileTimes::new().set_modified(ft).set_accessed(ft);
    if let Err(e) = fs::set_times(dst, times) {
        log::warn!("Could not set timestamps on '{}': {}", dst.display(), e);
    }
}

pub fn save_image_with_metadata(
    image: &DynamicImage,
    hdr: Option<&DynamicImage>,
    output_path: &std::path::Path,
    source_path_str: &str,
    export_xmp: &export_metadata::ExportXmp,
    export_settings: &ExportSettings,
) -> Result<(), String> {
    let extension = output_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_lowercase();

    let is_srgb = export_settings.color_space_for(&extension) == OutputColorSpace::Srgb;
    let tiff_metadata =
        export_settings.keep_metadata && matches!(extension.as_str(), "tif" | "tiff");
    let tiff_exif = tiff_metadata
        .then(|| {
            export_metadata::export_exif(
                source_path_str,
                export_settings.strip_gps,
                Some(image.dimensions()),
                is_srgb,
                export_xmp,
            )
        })
        .flatten();
    let tiff_xmp = tiff_metadata
        .then(|| {
            export_metadata::export_xmp_packet(
                source_path_str,
                export_settings.strip_gps,
                export_xmp,
            )
        })
        .flatten();

    let mut image_bytes = encode_image_to_bytes(
        image,
        &extension,
        export_settings,
        tiff_exif.as_ref(),
        tiff_xmp.as_deref(),
    )?;

    if export_settings.keep_metadata {
        export_metadata::write_image_with_metadata(
            &mut image_bytes,
            source_path_str,
            &extension,
            export_settings.strip_gps,
            export_xmp,
            export_settings.dpi,
            is_srgb,
        )?;
    }

    // For the sidecar decision below. Checked before the HDR gain map, which
    // adds an XMP packet of its own.
    #[cfg(not(target_os = "android"))]
    let has_embedded_xmp = exif_processing::has_embedded_xmp(&image_bytes);

    if let Some(hdr) = hdr {
        image_bytes = gain_map::attach(
            &image_bytes,
            image,
            hdr,
            export_settings.color_space_for(&extension),
            export_settings.jpeg_quality,
        )?;
    }

    #[cfg(target_os = "android")]
    {
        let file_name = output_path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| "Missing Android export file name".to_string())?;
        crate::platform::android::save_image_bytes_to_android_gallery(
            file_name,
            mime_type_for_extension(&extension),
            &image_bytes,
        )?;
    }

    #[cfg(not(target_os = "android"))]
    {
        if let Some(parent) = output_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create folder '{}': {}", parent.display(), e))?;
        }
        fs::write(output_path, image_bytes)
            .map_err(|e| format!("Failed to write file to '{}': {}", output_path.display(), e))?;
    }

    // Exports that came out without an embedded XMP packet (AVIF, or a splice
    // that failed) carry their metadata in a .xmp sidecar — the standard
    // fallback, and one every DAM reads. Written next to the export, since only
    // this side knows the output path.
    #[cfg(not(target_os = "android"))]
    if export_settings.keep_metadata
        && !has_embedded_xmp
        && let Some(xmp) = export_metadata::export_xmp_packet(
            source_path_str.split("?vc=").next().unwrap_or(source_path_str),
            export_settings.strip_gps,
            export_xmp,
        )
    {
        let sidecar = output_path.with_extension("xmp");
        // Losing the sidecar must not fail an otherwise good export.
        if let Err(e) = fs::write(&sidecar, xmp) {
            log::warn!("Failed to write XMP sidecar {}: {}", sidecar.display(), e);
        }
    }

    Ok(())
}

#[cfg(target_os = "android")]
pub fn mime_type_for_extension(extension: &str) -> &'static str {
    match extension {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "gif" => "image/gif",
        "tif" | "tiff" => "image/tiff",
        "jxl" => "image/jxl",
        _ => "application/octet-stream",
    }
}

fn jxl_color_encoding(space: OutputColorSpace) -> ColorEncoding {
    let rgb = space.rgb();
    let xy = |point: glam::DVec2| CIExy {
        x: point.x,
        y: point.y,
    };
    let custom = |gamma: f32| ColorEncoding {
        gamma: Some(1.0 / gamma),
        ..ColorEncoding::with_custom_white_point_and_primaries(
            xy(rgb.white),
            CustomPrimaries {
                red: xy(rgb.primaries[0]),
                green: xy(rgb.primaries[1]),
                blue: xy(rgb.primaries[2]),
            },
        )
    };
    match space {
        OutputColorSpace::Srgb => ColorEncoding::srgb(),
        OutputColorSpace::DisplayP3 => ColorEncoding::display_p3(),
        OutputColorSpace::Rec2020 => ColorEncoding {
            primaries: Primaries::Bt2100,
            transfer_function: TransferFunction::Bt709,
            ..ColorEncoding::srgb()
        },
        OutputColorSpace::AdobeRgb => custom(563.0 / 256.0),
        OutputColorSpace::ProPhotoRgb => custom(1.8),
    }
}

fn encode_hdr_jxl(image: &DynamicImage, quality: u8) -> Result<Vec<u8>, String> {
    const ENCODER_WHITE_NITS: f32 = 255.0;
    const MIN_DISTANCE: f32 = 0.1;

    let (width, height) = image.dimensions();
    let (mut samples, channels, layout) = if image.color().has_alpha() {
        (image.to_rgba32f().into_raw(), 4, PixelLayout::RgbaLinearF32)
    } else {
        (image.to_rgb32f().into_raw(), 3, PixelLayout::RgbLinearF32)
    };
    let curve = OutputColorSpace::Rec2020.curve();
    let absolute = REFERENCE_WHITE_NITS / ENCODER_WHITE_NITS;
    samples.par_chunks_exact_mut(channels).for_each(|pixel| {
        for sample in &mut pixel[..3] {
            *sample = curve.decode(sample.max(0.0)) * absolute;
        }
    });
    let peak_nits = samples
        .par_chunks_exact(channels)
        .map(|pixel| pixel[0].max(pixel[1]).max(pixel[2]))
        .reduce(|| absolute, f32::max)
        * ENCODER_WHITE_NITS;

    let distance = quality_to_distance(calibrated_jxl_quality(f32::from(quality)));
    let metadata = ImageMetadata::new().with_intensity_target(peak_nits);
    LossyConfig::new(distance.max(MIN_DISTANCE))
        .encode_request(width, height, layout)
        .with_color_encoding(ColorEncoding::bt2100_pq())
        .with_metadata(&metadata)
        .encode(bytemuck::cast_slice(&samples))
        .map_err(|e| format!("Failed to encode HDR JXL: {}", e))
}

pub fn encode_image_to_bytes(
    image: &DynamicImage,
    output_format: &str,
    export_settings: &ExportSettings,
    tiff_metadata: Option<&little_exif::metadata::Metadata>,
    tiff_xmp: Option<&str>,
) -> Result<Vec<u8>, String> {
    let jpeg_quality = export_settings.jpeg_quality;
    let color_space = export_settings.color_space_for(output_format);
    let mut image_bytes = Vec::new();
    let mut cursor = Cursor::new(&mut image_bytes);

    match output_format.to_lowercase().as_str() {
        "jxl" if export_settings.hdr_output(output_format) == Some(HdrOutput::Pq) => {
            return encode_hdr_jxl(image, jpeg_quality);
        }
        "jxl" => {
            let (width, height) = image.dimensions();
            let has_alpha = image.color().has_alpha();
            let (pixels, layout, linear_layout) = if has_alpha {
                let pixels = image.to_rgba8().into_raw();
                (pixels, PixelLayout::Rgba8, PixelLayout::RgbaLinearF32)
            } else {
                let pixels = image.to_rgb8().into_raw();
                (pixels, PixelLayout::Rgb8, PixelLayout::RgbLinearF32)
            };
            let channels = layout.bytes_per_pixel();
            let metadata = match color_space {
                OutputColorSpace::Srgb => ImageMetadata::new(),
                _ => ImageMetadata::new().with_icc_profile(color_space.icc_profile()),
            };

            let jxl_data = if jpeg_quality == 100 {
                LosslessConfig::new()
                    .with_tree_learning(false)
                    .encode_request(width, height, layout)
                    .with_metadata(&metadata)
                    .encode(&pixels)
                    .map_err(|e| format!("Failed to encode lossless JXL: {}", e))?
            } else {
                let jxl_quality = calibrated_jxl_quality(jpeg_quality as f32);
                let config = LossyConfig::new(quality_to_distance(jxl_quality));

                if color_space == OutputColorSpace::Srgb {
                    config.encode_request(width, height, layout).encode(&pixels)
                } else {
                    let to_linear_srgb = color_space.linear_srgb_decoder();
                    let mut linear = vec![0.0f32; pixels.len()];
                    linear
                        .par_chunks_exact_mut(channels)
                        .zip(pixels.par_chunks_exact(channels))
                        .for_each(|(linear, encoded)| {
                            let rgb = to_linear_srgb([encoded[0], encoded[1], encoded[2]]);
                            linear[..3].copy_from_slice(&rgb);
                            if let Some(alpha) = encoded.get(3) {
                                linear[3] = f32::from(*alpha) / 255.0;
                            }
                        });
                    config
                        .encode_request(width, height, linear_layout)
                        .with_color_encoding(jxl_color_encoding(color_space))
                        .encode(bytemuck::cast_slice(&linear))
                }
                .map_err(|e| format!("Failed to encode lossy JXL: {}", e))?
            };

            return Ok(jxl_data);
        }
        "webp" => {
            let encoder = webp::Encoder::from_image(image)
                .map_err(|_| "Failed to create WebP encoder".to_string())?;
            let mut webp_data = encoder.encode(jpeg_quality as f32).to_vec();
            if color_space != OutputColorSpace::Srgb {
                export_metadata::embed_webp_icc(&mut webp_data, color_space.icc_profile());
            }
            return Ok(webp_data);
        }
        "jpg" | "jpeg" => {
            let (width, height) = image.dimensions();
            // The JPEG format itself tops out at 65535 on a side, which the
            // encoder surfaces as u16 dimensions. Refuse rather than truncate.
            let (width, height) = (
                u16::try_from(width).map_err(|_| format!("Image too wide for JPEG: {width}px"))?,
                u16::try_from(height).map_err(|_| format!("Image too tall for JPEG: {height}px"))?,
            );
            // Fork: jpeg-encoder with per-image Huffman tables (same decode, 5-22%
            // smaller files) and forced 4:4:4 chroma. Progressive was measured and
            // rejected: it grew 4:4:4 photographic files by 4-13%.
            let mut encoder = jpeg_encoder::Encoder::new(&mut cursor, jpeg_quality);
            encoder.set_optimized_huffman_tables(true);
            encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::R_4_4_4);
            encoder
                .add_icc_profile(color_space.icc_profile())
                .map_err(|e| e.to_string())?;
            if let Some(dpi) = export_settings.dpi {
                encoder.set_density(jpeg_encoder::PixelDensity::dpi(dpi));
            }
            // Encode RGBA/RGB buffers in place (alpha is ignored) instead of
            // copying to a fresh RGB buffer — keeps export memory down.
            let converted;
            let (samples, color_type) = match image {
                DynamicImage::ImageRgba8(rgba) => (rgba.as_raw(), jpeg_encoder::ColorType::Rgba),
                DynamicImage::ImageRgb8(rgb) => (rgb.as_raw(), jpeg_encoder::ColorType::Rgb),
                other => {
                    converted = other.to_rgb8();
                    (converted.as_raw(), jpeg_encoder::ColorType::Rgb)
                }
            };
            encoder
                .encode(samples, width, height, color_type)
                .map_err(|e| e.to_string())?;
        }
        "png" => {
            let converted;
            let image_to_encode = if image.as_rgb32f().is_some() {
                converted = DynamicImage::ImageRgb16(image.to_rgb16());
                &converted
            } else if image.as_rgba32f().is_some() {
                // PNG has no float samples; keep the (cut-out) alpha at 16 bits.
                converted = DynamicImage::ImageRgba16(image.to_rgba16());
                &converted
            } else {
                image
            };

            let mut encoder = PngEncoder::new(&mut cursor);
            encoder
                .set_icc_profile(color_space.icc_profile().to_vec())
                .map_err(|e| e.to_string())?;
            image_to_encode
                .write_with_encoder(encoder)
                .map_err(|e| e.to_string())?;
            if let Some(dpi) = export_settings.dpi {
                insert_png_phys_chunk(&mut image_bytes, dpi);
            }
        }
        "tif" | "tiff" => {
            let samples = match export_settings.tiff_bit_depth {
                TiffBitDepth::Eight => TiffSamples::Eight,
                TiffBitDepth::Sixteen => TiffSamples::Sixteen,
            };
            return encode_tiff_with_metadata(
                image,
                samples,
                tiff_metadata,
                tiff_xmp,
                Some(color_space.icc_profile()),
                export_settings.dpi,
            );
        }
        "avif" => {
            image
                .write_to(&mut cursor, image::ImageFormat::Avif)
                .map_err(|e| e.to_string())?;
        }
        _ => return Err(format!("Unsupported file format: {}", output_format)),
    };
    Ok(image_bytes)
}

fn insert_png_phys_chunk(image_bytes: &mut Vec<u8>, dpi: u16) {
    let pixels_per_meter = (f64::from(dpi) / 0.0254).round() as u32;
    let mut data = Vec::with_capacity(9);
    data.extend_from_slice(&pixels_per_meter.to_be_bytes());
    data.extend_from_slice(&pixels_per_meter.to_be_bytes());
    data.push(1);
    export_metadata::insert_png_chunk(image_bytes, b"pHYs", &data);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::export::settings::{ExportSettings, TiffBitDepth};
    use image::ImageBuffer;

    /// Guards the properties the JPEG path promises: progressive scan order,
    /// full-resolution chroma (4:4:4), and an embedded ICC profile. A quiet
    /// regression in any of these (say, from an encoder swap) would change
    /// shipped files without failing any other test.
    /// Fork: a cut-out (transparent) export keeps its alpha in PNG and TIFF; an
    /// opaque render still writes a plain RGB TIFF.
    #[test]
    fn cutout_alpha_survives_png_and_tiff() {
        let transparent = DynamicImage::ImageRgba8(ImageBuffer::from_fn(8, 4, |x, _| {
            image::Rgba([200, 100, 50, if x < 4 { 255 } else { 0 }])
        }));
        let opaque = DynamicImage::ImageRgba8(ImageBuffer::from_pixel(8, 4, image::Rgba([1, 2, 3, 255])));
        for (format, depth) in [("png", TiffBitDepth::Eight), ("tiff", TiffBitDepth::Eight), ("tiff", TiffBitDepth::Sixteen)] {
            let settings = ExportSettings {
                jpeg_quality: 90,
                tiff_bit_depth: depth,
                color_space: Default::default(),
                hdr: false,
                hdr_headroom: crate::render::hdr::Headroom::DEFAULT_STOPS,
                resize: None,
                border: None,
                pad: None,
                keep_metadata: false,
                preserve_timestamps: false,
                strip_gps: false,
                filename_template: None,
                watermark: None,
                export_masks: false,
                preserve_folders: false,
                destination_type: None,
                subfolder: None,
                dpi: None,
                on_conflict: None,
                export_original: None,
            };
            let bytes = encode_image_to_bytes(&transparent, format, &settings, None, None).unwrap();
            let decoded = image::load_from_memory(&bytes).unwrap().to_rgba8();
            assert_eq!(decoded.get_pixel(0, 0)[3], 255, "{format}: kept area opaque");
            assert_eq!(decoded.get_pixel(7, 0)[3], 0, "{format}: cut area transparent");
            if format == "tiff" {
                let plain = encode_image_to_bytes(&opaque, format, &settings, None, None).unwrap();
                assert!(!image::load_from_memory(&plain).unwrap().color().has_alpha(), "opaque TIFF stays RGB");
            }
        }
    }

    #[test]
    fn exported_jpegs_are_tagged_full_chroma_and_baseline() {
        let image = DynamicImage::ImageRgb8(ImageBuffer::from_fn(64, 48, |x, y| {
            image::Rgb([(x * 4) as u8, (y * 5) as u8, 128])
        }));
        let settings = ExportSettings {
            jpeg_quality: 90,
            tiff_bit_depth: TiffBitDepth::Sixteen,
            color_space: Default::default(),
            hdr: false,
            hdr_headroom: crate::render::hdr::Headroom::DEFAULT_STOPS,
            resize: None,
            border: None,
            pad: None,
            keep_metadata: false,
            preserve_timestamps: false,
            strip_gps: false,
            filename_template: None,
            watermark: None,
            export_masks: false,
            preserve_folders: false,
            destination_type: None,
            subfolder: None,
            dpi: None,
            on_conflict: None,
            export_original: None,
        };
        let bytes = encode_image_to_bytes(&image, "jpg", &settings, None, None).unwrap();

        assert_eq!(&bytes[0..2], &[0xFF, 0xD8], "not a JPEG");

        // Baseline SOF0: progressive (SOF2) measured larger with this encoder
        // at 4:4:4, so its appearance here would be an unreviewed behaviour change.
        let has_sof0 = bytes.windows(2).any(|w| w == [0xFF, 0xC0]);
        let has_sof2 = bytes.windows(2).any(|w| w == [0xFF, 0xC2]);
        assert!(has_sof0 && !has_sof2, "expected a baseline scan (SOF0)");

        assert!(
            bytes.windows(12).any(|w| w == *b"ICC_PROFILE\0"),
            "expected an embedded ICC profile"
        );

        // In the SOF2 frame header each component carries packed h/v sampling
        // factors; 4:4:4 means every component reads 0x11.
        let sof = bytes.windows(2).position(|w| w == [0xFF, 0xC0]).unwrap();
        let component_count = bytes[sof + 9] as usize;
        assert_eq!(component_count, 3);
        for component in 0..component_count {
            let sampling = bytes[sof + 10 + component * 3 + 1];
            assert_eq!(sampling, 0x11, "component {component} is subsampled");
        }
    }

    #[test]
    fn xmp_file_is_written_only_when_the_photo_cannot_hold_it() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("DSCF4678.jpg");
        DynamicImage::new_rgb8(16, 16).save(&source).unwrap();
        // A title and no keywords, which used to leave a needless .xmp behind.
        let mut metadata = crate::metadata::sidecar::ImageMetadata::default();
        metadata.meta.title = "Suspender Buttons".to_string();
        let xmp = export_metadata::ExportXmp::from_metadata(&metadata);
        let settings: ExportSettings = serde_json::from_value(serde_json::json!({
            "jpegQuality": 85, "tiffBitDepth": 16, "colorSpace": "srgb",
            "resize": null, "keepMetadata": true, "stripGps": false,
            "filenameTemplate": null, "watermark": null
        }))
        .unwrap();
        let image = DynamicImage::new_rgb8(16, 16);
        for (extension, sidecar) in [
            ("jpg", false),
            ("png", false),
            ("webp", false),
            ("tif", false),
            ("jxl", false),
            ("avif", true),
        ] {
            let output = dir.path().join(format!("export-{extension}.{extension}"));
            save_image_with_metadata(
                &image,
                None,
                &output,
                source.to_str().unwrap(),
                &xmp,
                &settings,
            )
            .unwrap();
            assert!(output.exists());
            assert_eq!(output.with_extension("xmp").exists(), sidecar, "{extension}");
        }
    }

    /// `EXPORT_SAMPLE=<photo> cargo test --lib saves_a_real_photo -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn saves_a_real_photo() {
        let source = std::env::var("EXPORT_SAMPLE").unwrap();
        let dir = tempfile::tempdir().unwrap();
        let xmp = export_metadata::ExportXmp::from_metadata(
            &crate::metadata::sidecar::load_sidecar(Path::new(&format!("{source}.rrdata"))),
        );
        let image = DynamicImage::ImageRgba16(ImageBuffer::from_fn(4614, 3076, |x, y| {
            image::Rgba([(x * 14) as u16, (y * 21) as u16, (x * y) as u16, u16::MAX])
        }));
        let mut failed = Vec::new();
        for (extension, dpi) in [("png", Some(96)), ("png", None), ("jpg", Some(96)), ("tif", Some(96))] {
            let settings: ExportSettings = serde_json::from_value(serde_json::json!({
                "jpegQuality": 85, "tiffBitDepth": 16, "colorSpace": "srgb",
                "resize": null, "keepMetadata": true, "stripGps": false,
                "filenameTemplate": null, "watermark": null, "dpi": dpi,
            }))
            .unwrap();
            let output = dir.path().join(format!("out.{extension}"));
            let start = std::time::Instant::now();
            let saved = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                save_image_with_metadata(&image, None, &output, &source, &xmp, &settings)
            }));
            let ok = matches!(saved, Ok(Ok(())));
            let bytes = fs::read(&output).unwrap_or_default();
            let model = exif_processing::read_exif(&bytes).and_then(|exif| {
                exif.get_field(exif::Tag::Model, exif::In::PRIMARY)
                    .map(|field| field.display_value().to_string())
            });
            eprintln!(
                "{extension} dpi {dpi:?}: ok {ok}, {} MB, camera {model:?}, {:.2?}",
                bytes.len() >> 20,
                start.elapsed()
            );
            if !ok || (extension != "png" && model.is_none()) {
                failed.push(extension);
            }
        }
        assert!(failed.is_empty(), "failed: {failed:?}");
    }
}
