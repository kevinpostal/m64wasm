#include "vk_fixture.h"

void compute(const char *name, const char *comp, int probed)
{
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
    const VkSpecializationMapEntry entries[] = {{0, 0, 4}, {1, 4, 4}};
    const VkSpecializationInfo spec = {indirect ? 1u : 2u, entries, sizeof(constants), constants};
    VkComputePipelineCreateInfo info = {
        .sType = VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO, .layout = layout,
        .stage = {
            .sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_COMPUTE_BIT,
            .module = module(comp), .pName = "main", .pSpecializationInfo = &spec,
        },
    };
    VkPipeline pipeline;
    VK(vkCreateComputePipelines(device, VK_NULL_HANDLE, 1, &info, NULL, &pipeline));
    vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
    bind_sets(VK_PIPELINE_BIND_POINT_COMPUTE);
    vkCmdDispatch(cmd, GROUPS, 1, 1);
    submit();
    emit(output.words, output.size);
    if (probed) emit(probes.words, probes.size);
    vkDestroyPipeline(device, pipeline, NULL);
    vkDestroyShaderModule(device, info.stage.module, NULL);
    if (resolve) { release(staging); release(masks); }
    if (!indirect) release(offsets);
    release(output);
    release(probes);
}
