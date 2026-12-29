#include "vk_fixture.h"

static VkPipeline dispatch(const char *comp, const uint32_t *constants, uint32_t count, unsigned groups)
{
    const VkSpecializationMapEntry entries[] = {{0, 0, 4}, {1, 4, 4}, {2, 8, 4}, {3, 12, 4}, {4, 16, 4}};
    const VkSpecializationInfo spec = {count, entries, count * sizeof(*constants), constants};
    VkComputePipelineCreateInfo info = {
        .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO, .layout = layout,
        .stage = {
            .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
            .module = module(comp), .pName = "main", .pSpecializationInfo = &spec,
        },
    };
    VkPipeline pipeline;
    VK(vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &info, NULL, &pipeline));
    vkDestroyShaderModule(device, info.stage.module, NULL);
    vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
    bind_sets(VK_PIPELINE_BIND_POINT_COMPUTE);
    vkCmdDispatch(cmd, groups, 1, 1);
    return pipeline;
}

void extract(const char *name, const char *comp, int probed)
{
    enum { WIDTH = 16, HEIGHT = 8, RDRAM = 16, AA = 1 << 17 };
    const int half = !strcmp(name, "extract-5551");
    const int blank = !strcmp(name, "extract-blank");
    const int scaled = !strcmp(name, "extract-scaled");
    CHECK(half || blank || scaled || !strcmp(name, "extract-8888"));
    const uint32_t status = (blank ? 0 : half ? 2 : 3) | (scaled ? 0 : AA);
    const uint32_t constants[] = {RDRAM, status, scaled};
    // Start two pixels before address zero. Both negative addresses must wrap
    // within the selected slice; the second row advances by four pixels.
    const int32_t registers[] = {3, 4, -1, -1, 4, 2};
    struct Buffer vram = buffer(scaled ? 4 * RDRAM : RDRAM);
    struct Buffer hidden = buffer(vram.size / 2);
    if (half) {
        // RDRAM halfwords are pair-swapped; the two hidden coverage bits aren't.
        const uint16_t pixels[] = {0x07c0, 0xf801, 0xfffe, 0x003f, 0xf83e, 0x0001, 0x07ff, 0xffc0};
        const uint8_t coverage[] = {0, 1, 2, 3, 3, 2, 1, 0};
        memcpy(vram.words, pixels, sizeof(pixels));
        memcpy(hidden.words, coverage, sizeof(coverage));
    } else {
        const uint32_t slices[] = {
            0x1234561f, 0x789abc2a, 0xff80007f, 0x00abffda,
            0x11000000, 0x11010000, 0x11020000, 0x11030000,
            0x22000000, 0x22010000, 0x22020000, 0x22030000,
            0x33000000, 0x33010000, 0x33020000, 0x33030000,
        };
        memcpy(vram.words, slices, vram.size);
    }
    // Keep the whole workgroup inside the physical image so an incorrect
    // logical bounds check touches a visible canary, not an out-of-range texel.
    const VkExtent3D extent = {WIDTH, HEIGHT, 1};
    struct Image output = image(VK_FORMAT_R8G8B8A8_UINT, extent, VK_IMAGE_USAGE_STORAGE_BIT |
                                VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
    const VkImageSubresourceRange color = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1};
    const VkClearColorValue sentinel = {.uint32 = {0xa5, 0xa5, 0xa5, 0xa5}};
    struct Buffer readback = buffer(WIDTH * HEIGHT * 4);
    struct Buffer probes = buffer(WIDTH * HEIGHT * 2 * sizeof(uint32_t));
    transition(output, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
    vkCmdClearColorImage(cmd, output.handle, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, &sentinel, 1, &color);
    transition(output, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_GENERAL);
    bind_storage_image(output.view);
    bind_buffer(0, 1, vram);
    bind_buffer(0, 2, hidden);
    bind_buffer(0, 3, probes);
    vkCmdPushConstants(cmd, layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof(registers), registers);
    VkPipeline pipeline = dispatch(comp, constants, 3, 1);
    transition(output, VK_IMAGE_LAYOUT_GENERAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
    VkBufferImageCopy region = {.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1}, .imageExtent = extent};
    vkCmdCopyImageToBuffer(cmd, output.handle, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, readback.handle, 1, &region);
    submit();
    emit(readback.words, readback.size);
    if (probed) emit(probes.words, probes.size);
    vkDestroyPipeline(device, pipeline, NULL);
    destroy(output);
    release(vram);
    release(hidden);
    release(readback);
    release(probes);
}

static void upscale(const char *name, const char *comp, int probed)
{
    enum { RDRAM = 32, LOCAL = 8, SAMPLES = 4, COUNTERS = 96 };
    const int pre = !strncmp(name, "upscale-pre-", 12);
    CHECK(pre || !strncmp(name, "upscale-post-", 13));
    const char *width = name + (pre ? 12 : 13);
    const unsigned shift = !strcmp(width, "8") ? 0 : !strcmp(width, "16") ? 1 : 2;
    CHECK(shift != 2 || !strcmp(width, "32"));
    // Four pixels straddle the RDRAM wrap. In the halfword case a separate
    // depth surface starts at byte 12, so each active lane calls the helper twice.
    const unsigned addr = RDRAM - (2u << shift);
    const unsigned depth = shift == 1 ? 12 : addr;
    const uint32_t registers[] = {4, addr >> shift, depth >> 1};
    const uint32_t constants[] = {RDRAM, shift, addr == depth, LOCAL, SAMPLES};
    const uint8_t hidden[] = {0, 1, 2, 3, 3, 2, 1, 0, 1, 2, 3, 0, 2, 1, 0, 3};
    struct Buffer memory[] = {
        buffer(RDRAM), buffer(RDRAM / 2), buffer(RDRAM),
        buffer(RDRAM * SAMPLES), buffer(RDRAM / 2 * SAMPLES),
        buffer(LOCAL * COUNTERS * sizeof(uint32_t)),
    };
    uint8_t *ram = (uint8_t *)memory[0].words;
    uint8_t *ref = (uint8_t *)memory[2].words;
    for (unsigned i = 0; i < RDRAM; i++) ram[i] = 0x10 + i;
    memcpy(memory[1].words, hidden, sizeof(hidden));
    for (unsigned i = 2; i <= 4; i++) memset(memory[i].words, 0xa5, memory[i].size);
    // Byte 1, word 1 and depth pixel 0 already match. In particular, byte
    // zero changes without its odd partner, so hidden byte 0 must survive.
    ref[1] = ram[1];
    memcpy(ref + 4, ram + 4, 4);
    memcpy(ref + 12, ram + 12, 2);
    for (unsigned i = 0; i < 6; i++) bind_buffer(0, i, memory[i]);
    vkCmdPushConstants(cmd, layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof(registers), registers);
    VkPipeline pipeline = dispatch(comp, constants, 5, 1);
    submit();
    for (unsigned i = 2; i <= (pre ? 4u : 2u); i++) emit(memory[i].words, memory[i].size);
    if (probed) emit(memory[5].words, memory[5].size);
    vkDestroyPipeline(device, pipeline, NULL);
    for (unsigned i = 0; i < 6; i++) release(memory[i]);
}

void compute(const char *name, const char *comp, int probed)
{
    if (!strncmp(name, "upscale-", 8)) {
        upscale(name, comp, probed);
        return;
    }
    const int indirect = !strcmp(name, "indirect");
    const int resolve = !strcmp(name, "resolve");
    CHECK(indirect || resolve || !strcmp(name, "mask"));
    enum { LOCAL = 4, GROUPS = 5, WORDS = 6 * LOCAL };
    struct Buffer output = buffer((indirect ? 4 * LOCAL * GROUPS : WORDS) * sizeof(uint32_t));
    struct Buffer probes = buffer(LOCAL * GROUPS * sizeof(uint32_t));
    struct Buffer offsets, staging, masks;
    memset(output.words, 0xa5, output.size);
    bind_buffer(0, 0, output);
    bind_buffer(0, 3, probes);
    if (!indirect) {
        // Nonsequential pages, skip page 2 and exercise offsets[1].x as well.
        const uint32_t pages[GROUPS] = {3, 0, 5, 4, 1};
        offsets = buffer(1024 * 4 * sizeof(uint32_t));
        memcpy(offsets.words, pages, sizeof(pages));
        bind_buffer(1, 0, offsets);
    }
    if (resolve) {
        const uint32_t bits[LOCAL] = {UINT32_MAX, 0, 0xffff0000, 0x00ff00ff};
        staging = buffer(output.size);
        masks = buffer(output.size);
        for (unsigned i = 0; i < WORDS; i++) {
            staging.words[i] = 0x12345600 | i;
            masks.words[i] = bits[i % LOCAL];
        }
        bind_buffer(0, 1, staging);
        bind_buffer(0, 2, masks);
    }
    const uint32_t constants[] = {LOCAL, LOCAL}; // local_size_x and (where present) PAGE_STRIDE
    VkPipeline pipeline = dispatch(comp, constants, indirect ? 1 : 2, GROUPS);
    submit();
    emit(output.words, output.size);
    if (probed) emit(probes.words, probes.size);
    vkDestroyPipeline(device, pipeline, NULL);
    if (resolve) { release(staging); release(masks); }
    if (!indirect) release(offsets);
    release(output);
    release(probes);
}
