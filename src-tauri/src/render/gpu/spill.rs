//! Large textures in system memory when graphics memory is short (fork).
//!
//! NVIDIA's Linux driver never moves an application's images out of VRAM, so a
//! full-size render fails outright while another program holds the card. The GPU
//! can still read and write images that live in system memory over PCIe: slower,
//! but the render finishes. wgpu only ever asks for device-local images, so the
//! image is made through Vulkan here and wrapped as an ordinary texture.

/// Smaller textures stay where they are; the reserve below leaves room for them.
#[cfg(target_os = "linux")]
const MIN_SPILL_BYTES: u64 = 4 << 20;
/// Graphics memory to leave free for small allocations and the desktop.
#[cfg(target_os = "linux")]
const RESERVE_BYTES: u64 = 256 << 20;

pub trait SpillTextures {
    /// `create_texture`, but in system memory when the card is nearly full.
    fn create_large_texture(&self, desc: &wgpu::TextureDescriptor) -> wgpu::Texture;
}

impl SpillTextures for wgpu::Device {
    fn create_large_texture(&self, desc: &wgpu::TextureDescriptor) -> wgpu::Texture {
        #[cfg(target_os = "linux")]
        if let Some(texture) = linux::spilled(self, desc) {
            return texture;
        }
        self.create_texture(desc)
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use super::{MIN_SPILL_BYTES, RESERVE_BYTES};
    use ash::vk;
    use wgpu::hal::api::Vulkan;

    #[cfg(test)]
    thread_local! {
        /// Tests: `Some(true)` always spills, `Some(false)` never does.
        pub static OVERRIDE: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
    }

    fn vk_format(format: wgpu::TextureFormat) -> Option<vk::Format> {
        Some(match format {
            wgpu::TextureFormat::R8Unorm => vk::Format::R8_UNORM,
            wgpu::TextureFormat::Rgba8Unorm => vk::Format::R8G8B8A8_UNORM,
            wgpu::TextureFormat::Rgba16Float => vk::Format::R16G16B16A16_SFLOAT,
            wgpu::TextureFormat::Rgba16Uint => vk::Format::R16G16B16A16_UINT,
            wgpu::TextureFormat::R32Float => vk::Format::R32_SFLOAT,
            wgpu::TextureFormat::Rgba32Float => vk::Format::R32G32B32A32_SFLOAT,
            _ => return None,
        })
    }

    fn usages(usage: wgpu::TextureUsages) -> Option<(vk::ImageUsageFlags, wgpu::TextureUses)> {
        let known = [
            (
                wgpu::TextureUsages::COPY_SRC,
                vk::ImageUsageFlags::TRANSFER_SRC,
                wgpu::TextureUses::COPY_SRC,
            ),
            (
                wgpu::TextureUsages::COPY_DST,
                vk::ImageUsageFlags::TRANSFER_DST,
                wgpu::TextureUses::COPY_DST,
            ),
            (
                wgpu::TextureUsages::TEXTURE_BINDING,
                vk::ImageUsageFlags::SAMPLED,
                wgpu::TextureUses::RESOURCE,
            ),
            (
                wgpu::TextureUsages::STORAGE_BINDING,
                vk::ImageUsageFlags::STORAGE,
                wgpu::TextureUses::STORAGE_WRITE_ONLY,
            ),
        ];
        let mut rest = usage;
        let mut flags = vk::ImageUsageFlags::empty();
        let mut uses = wgpu::TextureUses::empty();
        for (wanted, flag, used) in known {
            if usage.contains(wanted) {
                rest -= wanted;
                flags |= flag;
                uses |= used;
            }
        }
        rest.is_empty().then_some((flags, uses))
    }

    /// Bytes this process can still take from the main graphics memory heap.
    fn free_bytes(
        instance: &ash::Instance,
        physical: vk::PhysicalDevice,
        extensions: &[&'static std::ffi::CStr],
    ) -> Option<u64> {
        if !extensions.contains(&ash::ext::memory_budget::NAME) {
            return None;
        }
        let mut budget = vk::PhysicalDeviceMemoryBudgetPropertiesEXT::default();
        let mut properties = vk::PhysicalDeviceMemoryProperties2::default().push_next(&mut budget);
        unsafe { instance.get_physical_device_memory_properties2(physical, &mut properties) };
        let memory = properties.memory_properties;
        let (heap, _) = memory
            .memory_heaps_as_slice()
            .iter()
            .enumerate()
            .filter(|(_, heap)| heap.flags.contains(vk::MemoryHeapFlags::DEVICE_LOCAL))
            .max_by_key(|(_, heap)| heap.size)?;
        Some(budget.heap_budget[heap].saturating_sub(budget.heap_usage[heap]))
    }

    pub fn spilled(device: &wgpu::Device, desc: &wgpu::TextureDescriptor) -> Option<wgpu::Texture> {
        if desc.dimension != wgpu::TextureDimension::D2
            || desc.sample_count != 1
            || !desc.view_formats.is_empty()
        {
            return None;
        }
        let texel = desc.format.block_copy_size(None)? as u64;
        let bytes = desc.size.width as u64
            * desc.size.height as u64
            * desc.size.depth_or_array_layers as u64
            * texel;
        if bytes < MIN_SPILL_BYTES {
            return None;
        }
        let format = vk_format(desc.format)?;
        let (usage, uses) = usages(desc.usage)?;

        // SAFETY: the image is created on this very device from `desc`, bound to
        // its own dedicated memory, and both are handed over to wgpu-hal, which
        // frees them with the texture. It starts out UNDEFINED/UNINITIALIZED.
        unsafe {
            let hal = device.as_hal::<Vulkan>()?;
            let instance = hal.shared_instance().raw_instance();
            let physical = hal.raw_physical_device();

            let free = free_bytes(instance, physical, hal.enabled_device_extensions());
            let short = free.is_some_and(|free| free < bytes + RESERVE_BYTES);
            #[cfg(test)]
            let short = OVERRIDE.get().unwrap_or(short);
            if !short {
                return None;
            }

            let raw = hal.raw_device();
            let image = raw
                .create_image(
                    &vk::ImageCreateInfo::default()
                        .image_type(vk::ImageType::TYPE_2D)
                        .format(format)
                        .extent(vk::Extent3D {
                            width: desc.size.width,
                            height: desc.size.height,
                            depth: 1,
                        })
                        .mip_levels(desc.mip_level_count)
                        .array_layers(desc.size.depth_or_array_layers)
                        .samples(vk::SampleCountFlags::TYPE_1)
                        .tiling(vk::ImageTiling::OPTIMAL)
                        .usage(usage)
                        .sharing_mode(vk::SharingMode::EXCLUSIVE)
                        .initial_layout(vk::ImageLayout::UNDEFINED),
                    None,
                )
                .ok()?;
            let needs = raw.get_image_memory_requirements(image);
            let memory = instance.get_physical_device_memory_properties(physical);
            let bound = memory
                .memory_types_as_slice()
                .iter()
                .enumerate()
                .find(|(index, kind)| {
                    needs.memory_type_bits & (1 << index) != 0
                        && !kind
                            .property_flags
                            .contains(vk::MemoryPropertyFlags::DEVICE_LOCAL)
                })
                .and_then(|(index, _)| {
                    let mut dedicated = vk::MemoryDedicatedAllocateInfo::default().image(image);
                    raw.allocate_memory(
                        &vk::MemoryAllocateInfo::default()
                            .allocation_size(needs.size)
                            .memory_type_index(index as u32)
                            .push_next(&mut dedicated),
                        None,
                    )
                    .ok()
                })
                .and_then(|memory| match raw.bind_image_memory(image, memory, 0) {
                    Ok(()) => Some(memory),
                    Err(_) => {
                        raw.free_memory(memory, None);
                        None
                    }
                });
            let Some(memory) = bound else {
                raw.destroy_image(image, None);
                return None;
            };

            log::info!(
                "Graphics memory is short ({} MB free): '{}' {}x{} goes to system memory",
                free.unwrap_or(0) >> 20,
                desc.label.unwrap_or("texture"),
                desc.size.width,
                desc.size.height
            );
            let texture = hal.texture_from_raw(
                image,
                &wgpu::hal::TextureDescriptor {
                    label: desc.label,
                    size: desc.size,
                    mip_level_count: desc.mip_level_count,
                    sample_count: 1,
                    dimension: desc.dimension,
                    format: desc.format,
                    usage: uses,
                    memory_flags: wgpu::hal::MemoryFlags::empty(),
                    texture_binding_view_dimension: None,
                    view_formats: Vec::new(),
                },
                None,
                wgpu::hal::vulkan::TextureMemory::Dedicated(memory),
            );
            drop(hal);
            // `cleared: true` because wgpu cannot lazily clear a wrapped image.
            // Fresh system memory arrives zeroed, and the render passes write a
            // texture before reading it (pooled ones hold old pixels anyway).
            Some(device.create_texture_from_hal::<Vulkan>(
                texture,
                desc,
                wgpu::TextureUses::UNINITIALIZED,
                true,
            ))
        }
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::linux::OVERRIDE;
    use crate::app::state::GpuImageEntry;
    use crate::render::gpu::compute::upload_image;
    use crate::render::gpu::context::{GpuContext, capture_errors, reclaim_dropped_memory};
    use crate::render::gpu::processor::{
        GpuProcessor, GuidedNeeds, RenderOutputPrecision, RenderRequest, RenderedPixels,
    };
    use crate::render::source::RenderSource;
    use crate::render::uniforms::AllAdjustments;
    use image::{DynamicImage, Rgb32FImage};
    use std::sync::Arc;

    fn context() -> Option<GpuContext> {
        let instance =
            wgpu::Instance::new(wgpu::InstanceDescriptor::new_without_display_handle_from_env());
        let adapter =
            pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
                power_preference: wgpu::PowerPreference::HighPerformance,
                ..Default::default()
            }))
            .ok()?;
        let backend = adapter.get_info().backend;
        if backend != wgpu::Backend::Vulkan {
            return None;
        }
        let limits = adapter.limits();
        let (device, queue) =
            pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
                required_features: adapter.features()
                    & wgpu::Features::TEXTURE_ADAPTER_SPECIFIC_FORMAT_FEATURES,
                required_limits: limits.clone(),
                memory_hints: wgpu::MemoryHints::MemoryUsage,
                ..Default::default()
            }))
            .ok()?;
        Some(GpuContext {
            instance,
            adapter,
            device: Arc::new(device),
            queue: Arc::new(queue),
            limits,
            backend,
            display: Default::default(),
            viewer_display: Default::default(),
            pipelines: Default::default(),
            compute: Default::default(),
            motion_blur: Default::default(),
            pending_surface_size: Default::default(),
        })
    }

    fn photo(width: u32, height: u32) -> DynamicImage {
        DynamicImage::ImageRgb32F(Rgb32FImage::from_fn(width, height, |x, y| {
            let ripple = ((x * 7 + y * 13) % 97) as f32 / 400.0;
            image::Rgb([
                x as f32 / width as f32 * 0.7 + ripple,
                y as f32 / height as f32 * 0.7 + ripple,
                0.3 + ripple,
            ])
        }))
    }

    /// The export's GPU steps: upload, straighten, guided maps, moiré, tiles.
    fn render(context: &GpuContext, image: &DynamicImage) -> Result<Vec<u8>, String> {
        let edits = serde_json::json!({ "rotation": 1.5 });
        let source = RenderSource::edited(image, 1, "spill-test.raf", &edits);
        let (width, height) = source.size();
        let mut adjustments = AllAdjustments::default();
        adjustments.global.exposure = 0.2;
        adjustments.global.moire = 0.8;

        let (result, error) = capture_errors(&context.device, || {
            let processor = GpuProcessor::new(context.clone(), width, height)?;
            let slot = upload_image(context, image);
            let input = source.render(context, &slot)?;
            let guided = processor.build_guided_coeffs(
                &input.view,
                width,
                height,
                0,
                false,
                GuidedNeeds::ALL,
            );
            let entry = GpuImageEntry {
                id: 1,
                texture: input.texture,
                texture_view: input.view,
                gf_coeffs_view: guided.coeffs,
                tone_base_view: guided.tone_base,
                haze_view: guided.haze,
                airlight_view: guided.airlight,
                is_raw: 0,
                footage: false,
                needs: GuidedNeeds::ALL,
                width,
                height,
                scale: 1.0,
                transform_key: 0,
                source_identity: 1,
                noise_key: 0,
            };
            let request = RenderRequest {
                adjustments,
                mask_bitmaps: &[],
                mask_cache_key: None,
                lut: None,
                roi: None,
                hsl_probe: false,
                motion_blur: Default::default(),
            };
            let mask = processor.mask_view(&[], width, height, None);
            let moire = processor
                .moire_reduced(&entry, &request, &mask)?
                .ok_or("moiré did not run")?;
            let (pixels, ..) = processor.run(
                &moire,
                &mask,
                request,
                false,
                RenderOutputPrecision::EightBit,
            )?;
            match pixels {
                RenderedPixels::U8(pixels) => Ok(pixels),
                RenderedPixels::U16(_) => Err("expected 8-bit pixels".to_string()),
            }
        });
        if let Some(compute) = context.compute.get() {
            compute.release_pools();
        }
        reclaim_dropped_memory(&context.device, &context.queue);
        match error {
            Some(error) => Err(error.to_string()),
            None => result,
        }
    }

    #[test]
    fn system_memory_renders_the_same_pixels() {
        let Some(context) = context() else {
            eprintln!("no Vulkan adapter; skipping");
            return;
        };
        let image = photo(1500, 1000);
        OVERRIDE.set(Some(true));
        let spilled = render(&context, &image).unwrap();
        OVERRIDE.set(Some(false));
        let normal = render(&context, &image);
        OVERRIDE.set(None);
        let (low, high) = spilled
            .iter()
            .fold((255, 0), |(low, high), p| (low.min(*p), high.max(*p)));
        assert!(high - low > 50, "the render came out flat");
        match normal {
            Ok(normal) => assert!(normal == spilled, "pixels differ"),
            Err(e) => eprintln!("not enough graphics memory to compare: {e}"),
        }
    }

    /// Run while another program fills the card:
    /// `cargo test --lib full_size_render_when_short -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn full_size_render_when_short() {
        let context = context().expect("a Vulkan adapter");
        let image = photo(7728, 5152);
        for (name, mode) in [
            ("graphics memory only", Some(false)),
            ("spilling when short", None),
            ("system memory only", Some(true)),
        ] {
            OVERRIDE.set(mode);
            let start = std::time::Instant::now();
            let result = render(&context, &image);
            eprintln!(
                "{name}: {} in {:.2?}",
                result.as_ref().map_or_else(|e| format!("FAILED ({e})"), |p| {
                    format!("{} MB of pixels", p.len() >> 20)
                }),
                start.elapsed()
            );
            if mode.is_none() {
                assert!(result.is_ok());
            }
        }
        OVERRIDE.set(None);
    }
}
