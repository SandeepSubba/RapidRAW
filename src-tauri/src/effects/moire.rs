//! Moiré (false colour) reduction — fork feature, see shaders/moire.wgsl.
//!
//! Fine fabric weaves photographed on sensors without an AA filter (the X-T5's
//! 40 MP X-Trans especially) demosaic into blotches of fake colour tens of pixels
//! wide. Colour noise reduction treats them as signal, so this pass smooths
//! chroma only over a wide, edge-aware radius. The radius is fixed in full-res
//! source pixels and divided by the texel scale, so previews and exports match.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};

use crate::render::gpu::compute::{
    Bind, ComputeEncoder, Grid, Group, IMAGE_FORMAT, Out, RGB_MODE, Slot,
};
use crate::render::uniforms::{AllAdjustments, MAX_MASKS};

/// Smoothing radius in full-resolution source pixels.
const RADIUS: f32 = 40.0;
/// Radius, in coarse texels, the smoothing pass aims for; larger radii are
/// reached by downsampling first.
const COARSE_RADIUS: f32 = 10.0;
const MAX_FACTOR: u32 = 8;
/// Above this coarse radius the smoothing samples every other texel.
const DENSE_RADIUS: f32 = 12.0;
/// Range sigmas: log luminance (brightness edges) and luminance-normalised
/// chroma (real colour changes). Moiré tints sit well inside the chroma sigma.
const SIGMA_LUMA: f32 = 0.2;
const SIGMA_CHROMA: f32 = 0.2;
const SIGMA_UPSAMPLE: f32 = 0.15;
const MASK_GROUPS: usize = MAX_MASKS / 4;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, bytemuck::Pod, bytemuck::Zeroable)]
struct Params {
    grid: Grid,
    shape: [f32; 4],
    range: [f32; 4],
    amount: [f32; 4],
    masks: [[f32; 4]; MASK_GROUPS],
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Moire {
    global: f32,
    masks: [f32; MAX_MASKS],
    count: u32,
}

/// Coarse downsampling factor and the smoothing radius in coarse texels.
fn footprint(scale: f32) -> (u32, f32) {
    let radius = RADIUS / scale.max(1e-3);
    let factor = (radius / COARSE_RADIUS).round().clamp(1.0, MAX_FACTOR as f32) as u32;
    (factor, (radius / factor as f32).max(1.0))
}

fn inverse_two_sigma_sq(sigma: f32) -> f32 {
    1.0 / (2.0 * sigma * sigma)
}

impl Moire {
    pub fn new(adjustments: &AllAdjustments, mask_layers: u32) -> Option<Self> {
        let count = adjustments
            .mask_count
            .min(mask_layers)
            .min(MAX_MASKS as u32);
        let mut masks = [0.0; MAX_MASKS];
        for (index, amount) in masks.iter_mut().enumerate().take(count as usize) {
            *amount = adjustments.mask_adjustments[index].moire.clamp(-1.0, 1.0);
        }
        let global = adjustments.global.moire.clamp(0.0, 1.0);
        (global > 0.0 || masks.iter().any(|amount| *amount > 0.0)).then_some(Self {
            global,
            masks,
            count,
        })
    }

    pub fn masked(&self) -> bool {
        self.masks.iter().any(|amount| *amount != 0.0)
    }

    pub fn cache_key(&self, input_id: u64, mask_key: u64, scale: f32) -> u64 {
        let mut hasher = DefaultHasher::new();
        (input_id, mask_key, self.global.to_bits(), self.count, scale.to_bits()).hash(&mut hasher);
        self.masks
            .iter()
            .for_each(|amount| amount.to_bits().hash(&mut hasher));
        hasher.finish()
    }

    pub fn encode(
        &self,
        enc: &mut ComputeEncoder,
        source: &wgpu::TextureView,
        size: (u32, u32),
        scale: f32,
        masks: &wgpu::TextureView,
    ) -> Slot {
        let (factor, radius) = footprint(scale);
        let coarse_size = (
            size.0.div_ceil(factor).max(1),
            size.1.div_ceil(factor).max(1),
        );
        let stride = if radius > DENSE_RADIUS { 2.0 } else { 1.0 };
        let sigma_spatial = radius * 0.5;
        let mut mask_amounts = [[0.0; 4]; MASK_GROUPS];
        for (index, amount) in self.masks.iter().enumerate() {
            mask_amounts[index / 4][index % 4] = *amount;
        }
        let params = |grid: Grid| Params {
            grid,
            shape: [
                radius.floor(),
                stride,
                inverse_two_sigma_sq(sigma_spatial),
                1.0 / factor as f32,
            ],
            range: [
                inverse_two_sigma_sq(SIGMA_LUMA),
                inverse_two_sigma_sq(SIGMA_CHROMA),
                inverse_two_sigma_sq(SIGMA_UPSAMPLE),
                0.0,
            ],
            amount: [self.global, self.count as f32, 0.0, 0.0],
            masks: mask_amounts,
        };

        let coarse = enc.texture("Moire Coarse", coarse_size, wgpu::TextureFormat::Rgba32Float);
        enc.run(
            Group::Common,
            "area_down",
            &Grid {
                flags: RGB_MODE,
                ..Grid::new(coarse_size).with_src(size)
            },
            coarse_size,
            &[source],
            Out::F32(&coarse.view),
            Bind::default(),
        );
        let smoothed = enc.texture("Moire Chroma", coarse_size, wgpu::TextureFormat::Rgba32Float);
        enc.run(
            Group::Moire,
            "mo_smooth",
            &params(Grid::new(coarse_size)),
            coarse_size,
            &[&coarse.view],
            Out::F32(&smoothed.view),
            Bind::default(),
        );
        let output = enc.texture("Moire", size, IMAGE_FORMAT);
        enc.run(
            Group::Moire,
            "mo_apply",
            &params(Grid::new(size)),
            size,
            &[source, &smoothed.view],
            Out::F16(&output.view),
            Bind {
                layers: Some(masks),
                ..Default::default()
            },
        );
        output.detach()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn footprint_keeps_the_same_reach_at_every_scale() {
        // Export at full resolution: downsample 4x, 10 coarse texels.
        assert_eq!(footprint(1.0), (4, 10.0));
        // A 2048 px preview of a 7728 px frame: no downsampling needed.
        let (factor, radius) = footprint(7728.0 / 2048.0);
        assert_eq!(factor, 1);
        assert!((radius - 10.6).abs() < 0.1);
        // Tiny thumbnails never drop below a 1-texel radius.
        assert_eq!(footprint(100.0), (1, 1.0));
    }

    #[test]
    fn inactive_without_any_amount() {
        let adjustments = AllAdjustments::default();
        assert!(Moire::new(&adjustments, 0).is_none());
        let mut adjustments = AllAdjustments::default();
        adjustments.global.moire = 0.5;
        let moire = Moire::new(&adjustments, 0).unwrap();
        assert!(!moire.masked());
    }

    #[test]
    fn mask_only_moire_is_active() {
        let mut adjustments = AllAdjustments::default();
        adjustments.mask_count = 1;
        adjustments.mask_adjustments[0].moire = 0.8;
        let moire = Moire::new(&adjustments, 1).unwrap();
        assert!(moire.masked());
        // A mask beyond the bound layers is ignored.
        assert!(Moire::new(&adjustments, 0).is_none());
    }
}
