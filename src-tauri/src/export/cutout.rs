//! Fork: transparent export from masks marked "cut out".
//!
//! A mask container with `cutout: true` (the scissors button in the Masks panel,
//! upstream's video cut-out flag, which the fork also offers on photos) keeps only
//! what it covers. On export to a format that carries alpha (PNG, WebP, TIFF, AVIF,
//! JPEG XL), the union of the visible cut-out masks becomes the alpha channel; JPEG
//! and the other formats stay opaque. Any border or padding added on export stays
//! opaque — it was put there on purpose.

use image::{DynamicImage, GrayImage, Luma, imageops};
use serde_json::Value;

use crate::export::geometry::{ExportGeometry, place_photo_on_canvas};

/// Output formats whose encoders write an alpha channel.
pub fn format_supports_alpha(output_format: &str) -> bool {
    matches!(
        output_format.to_lowercase().as_str(),
        "png" | "webp" | "tif" | "tiff" | "avif" | "jxl"
    )
}

fn is_cutout(container: &Value) -> bool {
    container["cutout"].as_bool() == Some(true) && container["visible"] != false
}

/// Union of the cut-out masks' bitmaps. `bitmaps` holds one entry per mask
/// container, in the same order as `adjustments.masks` (None for a mask that
/// produced no bitmap). None when no mask is a cut-out.
pub fn cutout_alpha(adjustments: &Value, bitmaps: &[Option<GrayImage>]) -> Option<GrayImage> {
    let containers = adjustments["masks"].as_array()?;
    let mut alpha: Option<GrayImage> = None;
    let mut any = false;
    for (container, bitmap) in containers.iter().zip(bitmaps) {
        if !is_cutout(container) {
            continue;
        }
        any = true;
        let Some(bitmap) = bitmap else { continue };
        match &mut alpha {
            None => alpha = Some(bitmap.clone()),
            Some(acc) if acc.dimensions() == bitmap.dimensions() => {
                acc.pixels_mut()
                    .zip(bitmap.pixels())
                    .for_each(|(a, b)| a[0] = a[0].max(b[0]));
            }
            Some(_) => {}
        }
    }
    // A cut-out mask that covers nothing (no bitmap yet) cuts the whole photo out
    // rather than silently exporting it opaque.
    match (any, alpha, bitmaps.iter().flatten().next()) {
        (false, _, _) => None,
        (true, Some(alpha), _) => Some(alpha),
        (true, None, Some(any_bitmap)) => {
            Some(GrayImage::new(any_bitmap.width(), any_bitmap.height()))
        }
        (true, None, None) => None,
    }
}

/// Fit the alpha to the exported photo (resize + the same canvas placement the
/// export geometry used; added borders/padding stay opaque) and write it into the
/// image's alpha channel, at the image's own bit depth.
pub fn apply_cutout(image: DynamicImage, alpha: &GrayImage, geometry: &ExportGeometry) -> DynamicImage {
    let scaled = imageops::resize(
        alpha,
        geometry.photo_w.max(1),
        geometry.photo_h.max(1),
        imageops::FilterType::Triangle,
    );
    let alpha = if geometry.is_identity() {
        scaled
    } else {
        place_photo_on_canvas(&scaled, geometry, Luma([255u8]), Some(Luma([255u8])))
    };
    let alpha = if alpha.dimensions() == (image.width(), image.height()) {
        alpha
    } else {
        imageops::resize(&alpha, image.width(), image.height(), imageops::FilterType::Triangle)
    };
    let level = |x: u32, y: u32| alpha.get_pixel(x, y)[0];

    match image {
        DynamicImage::ImageRgba16(_) | DynamicImage::ImageRgb16(_) | DynamicImage::ImageLumaA16(_) | DynamicImage::ImageLuma16(_) => {
            let mut rgba = image.into_rgba16();
            for (x, y, p) in rgba.enumerate_pixels_mut() {
                p[3] = u16::from(level(x, y)) * 257;
            }
            DynamicImage::ImageRgba16(rgba)
        }
        DynamicImage::ImageRgba32F(_) | DynamicImage::ImageRgb32F(_) => {
            let mut rgba = image.into_rgba32f();
            for (x, y, p) in rgba.enumerate_pixels_mut() {
                p[3] = f32::from(level(x, y)) / 255.0;
            }
            DynamicImage::ImageRgba32F(rgba)
        }
        other => {
            let mut rgba = other.into_rgba8();
            for (x, y, p) in rgba.enumerate_pixels_mut() {
                p[3] = level(x, y);
            }
            DynamicImage::ImageRgba8(rgba)
        }
    }
}

/// True when any pixel is not fully opaque (renders are RGBA with alpha 1 by
/// default, so the channel alone says nothing).
pub fn has_transparency(image: &DynamicImage) -> bool {
    match image {
        DynamicImage::ImageRgba8(buf) => buf.pixels().any(|p| p[3] < u8::MAX),
        DynamicImage::ImageRgba16(buf) => buf.pixels().any(|p| p[3] < u16::MAX),
        DynamicImage::ImageRgba32F(buf) => buf.pixels().any(|p| p[3] < 1.0),
        DynamicImage::ImageLumaA8(buf) => buf.pixels().any(|p| p[1] < u8::MAX),
        DynamicImage::ImageLumaA16(buf) => buf.pixels().any(|p| p[1] < u16::MAX),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageBuffer;
    use serde_json::json;

    fn geometry(w: u32, h: u32) -> ExportGeometry {
        ExportGeometry {
            canvas_w: w,
            canvas_h: h,
            photo_w: w,
            photo_h: h,
            offset_x: 0,
            offset_y: 0,
            border_x: 0,
            border_y: 0,
        }
    }

    fn half_mask(w: u32, h: u32) -> GrayImage {
        GrayImage::from_fn(w, h, |x, _| Luma([if x < w / 2 { 255 } else { 0 }]))
    }

    #[test]
    fn only_visible_cutout_masks_build_the_alpha() {
        let adjustments = json!({ "masks": [
            { "cutout": true, "visible": true },
            { "cutout": false, "visible": true },
            { "cutout": true, "visible": false },
        ]});
        let full = GrayImage::from_pixel(4, 2, Luma([255]));
        let bitmaps = vec![Some(half_mask(4, 2)), Some(full.clone()), Some(full)];
        let alpha = cutout_alpha(&adjustments, &bitmaps).unwrap();
        assert_eq!(alpha.get_pixel(0, 0)[0], 255);
        assert_eq!(alpha.get_pixel(3, 0)[0], 0);
        assert!(cutout_alpha(&json!({ "masks": [{ "visible": true }] }), &bitmaps[..1]).is_none());
    }

    #[test]
    fn alpha_lands_in_the_exported_pixels_at_their_bit_depth() {
        let alpha = half_mask(4, 2);
        let rgb8 = DynamicImage::ImageRgb8(ImageBuffer::from_pixel(4, 2, image::Rgb([10, 20, 30])));
        let out = apply_cutout(rgb8, &alpha, &geometry(4, 2));
        let out = out.as_rgba8().unwrap();
        assert_eq!(out.get_pixel(0, 0).0, [10, 20, 30, 255]);
        assert_eq!(out.get_pixel(3, 0)[3], 0);

        let rgba16 = DynamicImage::ImageRgba16(ImageBuffer::from_pixel(4, 2, image::Rgba([1000, 2000, 3000, 65535])));
        let out = apply_cutout(rgba16, &alpha, &geometry(4, 2));
        assert_eq!(out.as_rgba16().unwrap().get_pixel(3, 1)[3], 0);
        assert!(has_transparency(&out));
    }

    #[test]
    fn added_borders_stay_opaque() {
        let alpha = GrayImage::new(2, 2); // fully cut out
        let geo = ExportGeometry {
            canvas_w: 4,
            canvas_h: 4,
            photo_w: 2,
            photo_h: 2,
            offset_x: 1,
            offset_y: 1,
            border_x: 1,
            border_y: 1,
        };
        let image = DynamicImage::ImageRgba8(ImageBuffer::from_pixel(4, 4, image::Rgba([0, 0, 0, 255])));
        let out = apply_cutout(image, &alpha, &geo);
        let out = out.as_rgba8().unwrap();
        assert_eq!(out.get_pixel(0, 0)[3], 255);
        assert_eq!(out.get_pixel(1, 1)[3], 0);
    }

    #[test]
    fn opaque_renders_report_no_transparency() {
        let image = DynamicImage::ImageRgba8(ImageBuffer::from_pixel(2, 2, image::Rgba([1, 2, 3, 255])));
        assert!(!has_transparency(&image));
        assert!(format_supports_alpha("PNG") && !format_supports_alpha("jpg"));
    }
}
