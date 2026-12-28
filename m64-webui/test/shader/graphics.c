#include "vk_fixture.h"

static const VkImageSubresourceRange color = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, VK_REMAINING_ARRAY_LAYERS};

static struct Image create_image(VkFormat format, VkExtent3D extent, VkImageUsageFlags usage, uint32_t layers)
{
    struct Image img;
    VkImageCreateInfo info = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO, .imageType = VK_IMAGE_TYPE_2D, .format = format,
        .extent = extent, .mipLevels = 1, .arrayLayers = layers, .samples = VK_SAMPLE_COUNT_1_BIT, .usage = usage,
    };
    VK(vkCreateImage(device, &info, NULL, &img.handle));
    VkMemoryRequirements req;
    vkGetImageMemoryRequirements(device, img.handle, &req);
    VkMemoryAllocateInfo alloc = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size, .memoryTypeIndex = memory_type(req, 0),
    };
    VK(vkAllocateMemory(device, &alloc, NULL, &img.memory));
    VK(vkBindImageMemory(device, img.handle, img.memory, 0));
    VkImageViewCreateInfo view = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO, .image = img.handle,
        .format = format, .viewType = layers > 1 ? VK_IMAGE_VIEW_TYPE_2D_ARRAY : VK_IMAGE_VIEW_TYPE_2D,
        .subresourceRange = color,
    };
    VK(vkCreateImageView(device, &view, NULL, &img.view));
    return img;
}

struct Image image(VkFormat format, VkExtent3D extent, VkImageUsageFlags usage)
{
    return create_image(format, extent, usage, 1);
}

void destroy(struct Image img)
{
    vkDestroyImageView(device, img.view, NULL);
    vkDestroyImage(device, img.handle, NULL);
    vkFreeMemory(device, img.memory, NULL);
}

void transition(struct Image img, VkImageLayout from, VkImageLayout to)
{
    VkImageMemoryBarrier barrier = {
        .sType = VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER, .image = img.handle, .subresourceRange = color,
        .srcQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED, .dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED,
        .oldLayout = from, .newLayout = to, .srcAccessMask = VK_ACCESS_MEMORY_WRITE_BIT,
        .dstAccessMask = VK_ACCESS_MEMORY_READ_BIT | VK_ACCESS_MEMORY_WRITE_BIT,
    };
    vkCmdPipelineBarrier(cmd, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT,
                         0, 0, NULL, 0, NULL, 1, &barrier);
}

static VkPipeline create_pipeline(VkShaderModule vert, VkShaderModule frag, VkFormat format, uint32_t outputs,
                                  const int32_t *spec_values, unsigned spec_count)
{
    VkSpecializationMapEntry entries[] = {{1, 0, sizeof(int32_t)}, {2, sizeof(int32_t), sizeof(int32_t)}};
    VkSpecializationInfo specialization = {spec_count, entries, spec_count * sizeof(int32_t), spec_values};
    VkFormat formats[] = {format, format};
    VkPipelineShaderStageCreateInfo stages[] = {
        {.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_VERTEX_BIT,
         .module = vert, .pName = "main"},
        {.sType = VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, .stage = VK_SHADER_STAGE_FRAGMENT_BIT,
         .module = frag, .pName = "main", .pSpecializationInfo = spec_values ? &specialization : NULL},
    };
    VkPipelineRenderingCreateInfo rendering = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_RENDERING_CREATE_INFO, .colorAttachmentCount = outputs,
        .pColorAttachmentFormats = formats,
    };
    VkPipelineVertexInputStateCreateInfo vertex = {.sType = VK_STRUCTURE_TYPE_PIPELINE_VERTEX_INPUT_STATE_CREATE_INFO};
    VkPipelineInputAssemblyStateCreateInfo assembly = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_INPUT_ASSEMBLY_STATE_CREATE_INFO, .topology = VK_PRIMITIVE_TOPOLOGY_TRIANGLE_LIST,
    };
    VkViewport viewport = {0, 0, 2, 2, 0, 1};
    VkRect2D rect = {{0, 0}, {2, 2}};
    VkPipelineViewportStateCreateInfo view = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_VIEWPORT_STATE_CREATE_INFO, .viewportCount = 1, .pViewports = &viewport,
        .scissorCount = 1, .pScissors = &rect,
    };
    VkPipelineRasterizationStateCreateInfo raster = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_RASTERIZATION_STATE_CREATE_INFO, .lineWidth = 1,
    };
    VkPipelineMultisampleStateCreateInfo samples = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_MULTISAMPLE_STATE_CREATE_INFO, .rasterizationSamples = VK_SAMPLE_COUNT_1_BIT,
    };
    VkPipelineColorBlendAttachmentState color_write[] = {{.colorWriteMask = 15}, {.colorWriteMask = 15}};
    VkPipelineColorBlendStateCreateInfo blend = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_COLOR_BLEND_STATE_CREATE_INFO, .attachmentCount = outputs,
        .pAttachments = color_write,
    };
    VkGraphicsPipelineCreateInfo info = {
        .sType = VK_STRUCTURE_TYPE_GRAPHICS_PIPELINE_CREATE_INFO, .pNext = &rendering, .layout = layout,
        .stageCount = 2, .pStages = stages, .pVertexInputState = &vertex, .pInputAssemblyState = &assembly,
        .pViewportState = &view, .pRasterizationState = &raster, .pMultisampleState = &samples, .pColorBlendState = &blend,
    };
    VkPipeline pipeline;
    VK(vkCreateGraphicsPipelines(device, VK_NULL_HANDLE, 1, &info, NULL, &pipeline));
    return pipeline;
}

void graphics(const char *name, const char *vert, const char *frag, int probed)
{
    int deinterlace = !strcmp(name, "deinterlace");
    int divot = !strcmp(name, "divot") || !strcmp(name, "divot-fetch");
    int bug = !strcmp(name, "fetch-bug") || !strcmp(name, "fetch-bug-dither");
    int fetch = bug || !strcmp(name, "fetch") || !strcmp(name, "fetch-dither");
    int dual = bug || !strcmp(name, "divot-fetch");
    int scale = !strncmp(name, "scale", 5);
    int scale_aa = scale && strstr(name, "-aa");
    int scale_fetch = scale && !strncmp(name, "scale-fetch", 11);
    int scale_serrate = scale && strstr(name, "-serrate");
    CHECK(fetch || divot || deinterlace || scale || !strcmp(name, "blend"));
    const uint8_t pixels[] = {255,0,0,255, 0,255,0,128, 0,0,255,64, 255,255,255,0};
    const uint8_t cache[] = {
        10,50,90,7, 30,10,50,7, 20,30,70,7, 40,20,80,3,
        1,70,9,7, 2,60,8,2, 3,50,7,7, 4,40,6,7,
        11,90,19,7, 12,80,18,4, 13,70,17,7, 14,60,16,7,
        1,2,3,7, 10,20,30,7, 40,50,60,7, 4,5,6,7,
    };
    // VI fetch reads the center 2x2 of a framebuffer with a two-pixel border.
    // The upper pair has partial coverage, the lower pair is fully covered.
    const uint8_t vram[6][6][4] = {
        [1] = {[1] = {8,220,40,7}, {96,112,64,7}, {120,70,99,7}, {10,44,66,0}},
        [2] = {{240,40,7,7}, {64,144,120,7}, {80,100,121,3}, {40,60,80,5}, {10,10,230,2}, {8,88,184,7}},
        [3] = {[1] = {160,80,208,7}, {74,93,110,7}, {56,78,98,7}, {152,56,72,7}},
        [4] = {[1] = {80,92,111,7}, {75,80,104,7}, {78,95,127,7}, {63,72,100,7}},
    };
    uint8_t scale_data[2 * 4 * 4 * 4];
    for (unsigned layer = 0; layer < 2; layer++)
        for (unsigned y = 0; y < 4; y++)
            for (unsigned x = 0; x < 4; x++) {
                uint8_t *texel = scale_data + ((layer * 4 + y) * 4 + x) * 4;
                texel[0] = (uint8_t)(16 + 32 * x + 8 * y + 100 * layer);
                texel[1] = (uint8_t)(24 + 16 * x + 8 * y + 100 * layer);
                texel[2] = (uint8_t)(32 + 8 * x + 16 * y + 100 * layer);
                texel[3] = 255;
            }
    uint32_t outputs = dual ? 2 : 1, layers = divot || scale ? 2 : 1;
    VkFormat format = divot || fetch || scale ? VK_FORMAT_R8G8B8A8_UINT : VK_FORMAT_R8G8B8A8_UNORM;
    VkFormat out_format = divot || fetch ? VK_FORMAT_R8G8B8A8_UINT : VK_FORMAT_R8G8B8A8_UNORM;
    struct Buffer upload = buffer(scale ? sizeof(scale_data) : fetch ? sizeof(vram) : divot ? sizeof(cache) : sizeof(pixels));
    struct Buffer readback = buffer(16 * outputs), vertices = buffer(3 * sizeof(uint32_t));
    struct Buffer fragments = buffer(4 * (fetch || scale ? 96 : divot ? 64 : 1) * sizeof(uint32_t));
    memcpy(upload.words, scale ? (const void *)scale_data : fetch ? (const void *)vram : divot ? cache : pixels, upload.size);
    const VkExtent3D extent = {2, 2, 1}, source = {scale ? 4 : fetch ? 6 : divot ? 4 : 2, scale ? 4 : fetch ? 6 : 2, 1};
    struct Image input = create_image(format, source, VK_IMAGE_USAGE_TRANSFER_DST_BIT | VK_IMAGE_USAGE_SAMPLED_BIT, layers);
    struct Image output[2];
    VkBufferImageCopy region = {.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, layers}, .imageExtent = source};
    transition(input, VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL);
    vkCmdCopyBufferToImage(cmd, upload.handle, input.handle, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, 1, &region);
    transition(input, VK_IMAGE_LAYOUT_TRANSFER_DST_OPTIMAL, VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
    VkSampler sampler = VK_NULL_HANDLE;
    if (deinterlace) {
        VkSamplerCreateInfo info = {
            .sType = VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO, .addressModeU = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
            .addressModeV = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE, .addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE,
        };
        VK(vkCreateSampler(device, &info, NULL, &sampler));
        float offset = 0.5f; // Advance one texel vertically; clamp the second row.
        vkCmdPushConstants(cmd, layout, VK_SHADER_STAGE_VERTEX_BIT, 0, sizeof(offset), &offset);
    }
    // Match VideoInterface::aa_fetch_stage: specialization ID 1 selects VI
    // meta-AA (bit 17) and the optional dither filter (bit 16).
    int32_t vi_status = 1 << 17;
    if (fetch) {
        const int32_t offset[] = {2, 2};
        vkCmdPushConstants(cmd, layout, VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(offset), offset);
        if (strstr(name, "-dither"))
            vi_status |= 1 << 16;
    }
    int32_t scale_spec[2] = {0, 0};
    const int32_t *spec = fetch ? &vi_status : NULL;
    unsigned spec_count = fetch ? 1 : 0;
    struct Buffer gamma = {0};
    VkBufferView gamma_view = VK_NULL_HANDLE;
    if (scale) {
        int32_t status = 0;
        if (scale_aa)
            status |= 1 << 18;
        if (strstr(name, "-gamma"))
            status |= 1 << 3;
        if (strstr(name, "-gammadither") || strstr(name, "-partial"))
            status |= 1 << 2;
        scale_spec[0] = status;
        scale_spec[1] = scale_fetch ? 1 : 0;
        spec = scale_spec;
        spec_count = 2;
        const int32_t push[10] = {0, 0, 0, 0, scale_aa ? 1536 : 1024,
                                  scale_aa ? (scale_fetch ? 512 : 1536) : 1024, 7,
                                  scale_serrate ? 1 : 0, scale_serrate ? 1 : 0, 0};
        vkCmdPushConstants(cmd, layout, VK_SHADER_STAGE_FRAGMENT_BIT, 0, sizeof(push), push);
        gamma = buffer(256 + 256 * 64);
        uint8_t *entries = (uint8_t *)gamma.words;
        for (unsigned i = 0; i < 256 + 256 * 64; i++)
            entries[i] = (uint8_t)(i * 73 + 19);
        VkBufferViewCreateInfo view = {
            .sType = VK_STRUCTURE_TYPE_BUFFER_VIEW_CREATE_INFO, .buffer = gamma.handle,
            .format = VK_FORMAT_R8_UINT, .offset = 0, .range = 256 + 256 * 64,
        };
        VK(vkCreateBufferView(device, &view, NULL, &gamma_view));
    }
    bind_image(input.view, sampler);
    bind_buffer(0, 3, vertices);
    bind_buffer(0, 4, fragments);
    if (scale) {
        bind_texel_buffer(gamma_view);
        bind_two_sets();
    } else {
        bind_sets(VK_PIPELINE_BIND_POINT_GRAPHICS);
    }
    VkShaderModule vs = module(vert), fs = module(frag);
    VkPipeline pipeline = create_pipeline(vs, fs, out_format, outputs, spec, spec_count);
    vkCmdBindPipeline(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, pipeline);
    VkRenderingAttachmentInfo target[2];
    for (unsigned i = 0; i < outputs; ++i) {
        output[i] = image(out_format, extent, VK_IMAGE_USAGE_COLOR_ATTACHMENT_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT);
        transition(output[i], VK_IMAGE_LAYOUT_UNDEFINED, VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL);
        target[i] = (VkRenderingAttachmentInfo) {
            .sType = VK_STRUCTURE_TYPE_RENDERING_ATTACHMENT_INFO, .imageView = output[i].view,
            .imageLayout = VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL, .loadOp = VK_ATTACHMENT_LOAD_OP_CLEAR,
            .storeOp = VK_ATTACHMENT_STORE_OP_STORE, .clearValue.color.float32 = {1, 0, 1, 1},
        };
    }
    VkRenderingInfo draw = {
        .sType = VK_STRUCTURE_TYPE_RENDERING_INFO, .renderArea.extent = {2, 2}, .layerCount = 1,
        .colorAttachmentCount = outputs, .pColorAttachments = target,
    };
    vkCmdBeginRendering(cmd, &draw);
    vkCmdDraw(cmd, 3, 1, 0, 0);
    vkCmdEndRendering(cmd);
    region.imageExtent = extent;
    region.imageSubresource.layerCount = 1;
    for (unsigned i = 0; i < outputs; ++i) {
        region.bufferOffset = 16 * i;
        transition(output[i], VK_IMAGE_LAYOUT_COLOR_ATTACHMENT_OPTIMAL, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL);
        vkCmdCopyImageToBuffer(cmd, output[i].handle, VK_IMAGE_LAYOUT_TRANSFER_SRC_OPTIMAL, readback.handle, 1, &region);
    }
    submit();
    emit(readback.words, readback.size);
    if (probed) { emit(vertices.words, vertices.size); emit(fragments.words, fragments.size); }
    vkDestroyPipeline(device, pipeline, NULL);
    vkDestroyShaderModule(device, vs, NULL);
    vkDestroyShaderModule(device, fs, NULL);
    vkDestroySampler(device, sampler, NULL);
    destroy(input);
    for (unsigned i = 0; i < outputs; ++i)
        destroy(output[i]);
    if (scale) {
        vkDestroyBufferView(device, gamma_view, NULL);
        release(gamma);
    }
    release(upload);
    release(readback);
    release(vertices);
    release(fragments);
}
