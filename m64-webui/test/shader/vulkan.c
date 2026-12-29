#include "vk_fixture.h"

static VkPhysicalDevice gpu;
static VkQueue queue;
static VkDescriptorSet sets[2];
VkDevice device;
VkCommandBuffer cmd;
VkPipelineLayout layout;

uint32_t memory_type(VkMemoryRequirements req, VkMemoryPropertyFlags flags)
{
    VkPhysicalDeviceMemoryProperties props;
    vkGetPhysicalDeviceMemoryProperties(gpu, &props);
    for (unsigned i = 0; i < props.memoryTypeCount; i++)
        if ((req.memoryTypeBits & (1u << i)) && (props.memoryTypes[i].propertyFlags & flags) == flags)
            return i;
    fprintf(stderr, "No suitable memory type\n");
    exit(1);
}

struct Buffer buffer(size_t size)
{
    struct Buffer b = {.size = size};
    VkBufferCreateInfo info = {
        .sType = VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO, .size = size,
        .usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_UNIFORM_BUFFER_BIT |
                 VK_BUFFER_USAGE_UNIFORM_TEXEL_BUFFER_BIT |
                 VK_BUFFER_USAGE_TRANSFER_SRC_BIT | VK_BUFFER_USAGE_TRANSFER_DST_BIT,
    };
    VK(vkCreateBuffer(device, &info, NULL, &b.handle));
    VkMemoryRequirements req;
    vkGetBufferMemoryRequirements(device, b.handle, &req);
    VkMemoryAllocateInfo alloc = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, .allocationSize = req.size,
        .memoryTypeIndex = memory_type(req, VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT),
    };
    VK(vkAllocateMemory(device, &alloc, NULL, &b.memory));
    VK(vkBindBufferMemory(device, b.handle, b.memory, 0));
    void *mapped;
    VK(vkMapMemory(device, b.memory, 0, size, 0, &mapped));
    b.words = memset(mapped, 0, size);
    return b;
}

void release(struct Buffer b)
{
    vkUnmapMemory(device, b.memory);
    vkDestroyBuffer(device, b.handle, NULL);
    vkFreeMemory(device, b.memory, NULL);
}

VkShaderModule module(const char *path)
{
    VkShaderModuleCreateInfo info = {.sType = VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO};
    info.pCode = load(path, &info.codeSize);
    VkShaderModule shader;
    VK(vkCreateShaderModule(device, &info, NULL, &shader));
    free((void *)info.pCode);
    return shader;
}

void bind_buffer(unsigned set, unsigned index, struct Buffer buf)
{
    VkDescriptorBufferInfo desc = {.buffer = buf.handle, .range = buf.size};
    VkWriteDescriptorSet write = {
        .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = sets[set], .dstBinding = index,
        .descriptorCount = 1, .pBufferInfo = &desc,
        .descriptorType = set ? VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER : VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,
    };
    vkUpdateDescriptorSets(device, 1, &write, 0, NULL);
}

static void update_image(VkImageView view, VkSampler sampler, VkDescriptorType type, VkImageLayout image_layout)
{
    VkDescriptorImageInfo desc = {sampler, view, image_layout};
    VkWriteDescriptorSet write = {
        .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = sets[0], .descriptorCount = 1,
        .descriptorType = type, .pImageInfo = &desc,
    };
    vkUpdateDescriptorSets(device, 1, &write, 0, NULL);
}

void bind_image(VkImageView view, VkSampler sampler)
{
    update_image(view, sampler, sampler ? VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER : VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE,
                 VK_IMAGE_LAYOUT_SHADER_READ_ONLY_OPTIMAL);
}

void bind_storage_image(VkImageView view)
{
    update_image(view, VK_NULL_HANDLE, VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, VK_IMAGE_LAYOUT_GENERAL);
}

void bind_texel_buffer(VkBufferView view)
{
    VkWriteDescriptorSet write = {
        .sType = VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, .dstSet = sets[1], .dstBinding = 0,
        .descriptorCount = 1, .descriptorType = VK_DESCRIPTOR_TYPE_UNIFORM_TEXEL_BUFFER,
        .pTexelBufferView = &view,
    };
    vkUpdateDescriptorSets(device, 1, &write, 0, NULL);
}

void bind_two_sets(void)
{
    vkCmdBindDescriptorSets(cmd, VK_PIPELINE_BIND_POINT_GRAPHICS, layout, 0, 2, sets, 0, NULL);
}

void bind_sets(VkPipelineBindPoint point)
{
    vkCmdBindDescriptorSets(cmd, point, layout, 0, point == VK_PIPELINE_BIND_POINT_GRAPHICS ? 1 : 2, sets, 0, NULL);
}

void submit(void)
{
    VkMemoryBarrier barrier = {
        .sType = VK_STRUCTURE_TYPE_MEMORY_BARRIER,
        .srcAccessMask = VK_ACCESS_SHADER_WRITE_BIT | VK_ACCESS_TRANSFER_WRITE_BIT,
        .dstAccessMask = VK_ACCESS_HOST_READ_BIT,
    };
    vkCmdPipelineBarrier(cmd, VK_PIPELINE_STAGE_ALL_COMMANDS_BIT, VK_PIPELINE_STAGE_HOST_BIT, 0,
                         1, &barrier, 0, NULL, 0, NULL);
    VK(vkEndCommandBuffer(cmd));
    VkSubmitInfo work = {.sType = VK_STRUCTURE_TYPE_SUBMIT_INFO, .commandBufferCount = 1, .pCommandBuffers = &cmd};
    VK(vkQueueSubmit(queue, 1, &work, VK_NULL_HANDLE));
    VK(vkQueueWaitIdle(queue));
}

int main(int argc, char **argv)
{
    CHECK(argc == 4 || argc == 5);
    int draw = argc == 5, probed = !strcmp(argv[2], "probed");
    int vram = !draw && !strncmp(argv[1], "extract-", 8);
    int upscale = !draw && !strncmp(argv[1], "upscale-", 8);
    int scale = draw && !strncmp(argv[1], "scale", 5);
    VkApplicationInfo app = {.sType = VK_STRUCTURE_TYPE_APPLICATION_INFO, .apiVersion = VK_API_VERSION_1_3};
    VkInstanceCreateInfo instance_info = {.sType = VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, .pApplicationInfo = &app};
    VkInstance instance;
    VK(vkCreateInstance(&instance_info, NULL, &instance));
    uint32_t count = 1;
    VK(vkEnumeratePhysicalDevices(instance, &count, &gpu));
    CHECK(count == 1);
    VkPhysicalDeviceProperties props;
    vkGetPhysicalDeviceProperties(gpu, &props);
    CHECK(props.deviceType == VK_PHYSICAL_DEVICE_TYPE_CPU && strstr(props.deviceName, "llvmpipe"));
    VkQueueFamilyProperties family;
    vkGetPhysicalDeviceQueueFamilyProperties(gpu, &count, &family);
    CHECK(count && (family.queueFlags & VK_QUEUE_GRAPHICS_BIT) && (family.queueFlags & VK_QUEUE_COMPUTE_BIT));
    float priority = 1;
    VkDeviceQueueCreateInfo qinfo = {
        .sType = VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, .queueCount = 1, .pQueuePriorities = &priority,
    };
    VkPhysicalDeviceFeatures features = {.vertexPipelineStoresAndAtomics = draw, .fragmentStoresAndAtomics = draw};
    VkPhysicalDevice8BitStorageFeatures storage8 = {
        .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_8BIT_STORAGE_FEATURES, .storageBuffer8BitAccess = VK_TRUE,
    };
    VkPhysicalDevice16BitStorageFeatures storage16 = {
        .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_16BIT_STORAGE_FEATURES, .pNext = &storage8,
        .storageBuffer16BitAccess = VK_TRUE,
    };
    VkPhysicalDeviceDynamicRenderingFeatures dynamic = {
        .sType = VK_STRUCTURE_TYPE_PHYSICAL_DEVICE_DYNAMIC_RENDERING_FEATURES, .dynamicRendering = draw,
        .pNext = vram || upscale ? &storage16 : NULL,
    };
    VkDeviceCreateInfo dinfo = {
        .sType = VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, .queueCreateInfoCount = 1, .pQueueCreateInfos = &qinfo,
        .pEnabledFeatures = &features, .pNext = &dynamic,
    };
    VK(vkCreateDevice(gpu, &dinfo, NULL, &device));
    vkGetDeviceQueue(device, 0, 0, &queue);

    VkDescriptorType first = draw ? (!strcmp(argv[1], "deinterlace") ? VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER :
                              VK_DESCRIPTOR_TYPE_SAMPLED_IMAGE) :
                             (vram ? VK_DESCRIPTOR_TYPE_STORAGE_IMAGE : VK_DESCRIPTOR_TYPE_STORAGE_BUFFER);
    // Upscaling consumes bindings 0..4 for RDRAM and uses 5 for counters.
    const unsigned bindings0 = upscale ? 6 : 5;
    VkDescriptorPoolSize sizes[] = {
        {first, 1}, {VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, bindings0 - 1},
        {scale ? VK_DESCRIPTOR_TYPE_UNIFORM_TEXEL_BUFFER : VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1},
    };
    VkDescriptorPoolCreateInfo pool_info = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, .maxSets = 2, .poolSizeCount = 3, .pPoolSizes = sizes,
    };
    VkDescriptorPool pool;
    VK(vkCreateDescriptorPool(device, &pool_info, NULL, &pool));
    VkDescriptorSetLayoutBinding bindings[7];
    for (unsigned i = 0; i < bindings0; i++) {
        VkDescriptorType type = i ? VK_DESCRIPTOR_TYPE_STORAGE_BUFFER : first;
        bindings[i] = (VkDescriptorSetLayoutBinding){i, type, 1, VK_SHADER_STAGE_ALL, NULL};
    }
    bindings[bindings0] = (VkDescriptorSetLayoutBinding){
        0, scale ? VK_DESCRIPTOR_TYPE_UNIFORM_TEXEL_BUFFER : VK_DESCRIPTOR_TYPE_UNIFORM_BUFFER, 1, VK_SHADER_STAGE_ALL, NULL};
    VkDescriptorSetLayout layouts[2];
    for (int i = 0; i < 2; i++) {
        VkDescriptorSetLayoutCreateInfo info = {
            .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO,
            .bindingCount = i ? 1 : bindings0, .pBindings = bindings + i * bindings0,
        };
        VK(vkCreateDescriptorSetLayout(device, &info, NULL, &layouts[i]));
    }
    VkDescriptorSetAllocateInfo allocate = {
        .sType = VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, .descriptorPool = pool,
        .descriptorSetCount = 2, .pSetLayouts = layouts,
    };
    VK(vkAllocateDescriptorSets(device, &allocate, sets));
    VkPushConstantRange push = {VK_SHADER_STAGE_VERTEX_BIT, 0, sizeof(float)};
    if (draw && !strncmp(argv[1], "fetch", 5))
        push = (VkPushConstantRange){VK_SHADER_STAGE_FRAGMENT_BIT, 0, 2 * sizeof(int32_t)};
    if (scale)
        push = (VkPushConstantRange){VK_SHADER_STAGE_FRAGMENT_BIT, 0, 10 * sizeof(int32_t)};
    if (vram) push = (VkPushConstantRange){VK_SHADER_STAGE_COMPUTE_BIT, 0, 6 * sizeof(int32_t)};
    if (upscale) push = (VkPushConstantRange){VK_SHADER_STAGE_COMPUTE_BIT, 0, 3 * sizeof(uint32_t)};
    VkPipelineLayoutCreateInfo pipeline_info = {
        .sType = VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, .setLayoutCount = 2, .pSetLayouts = layouts,
        .pushConstantRangeCount = draw || vram || upscale, .pPushConstantRanges = &push,
    };
    VK(vkCreatePipelineLayout(device, &pipeline_info, NULL, &layout));
    VkCommandPool commands;
    VkCommandPoolCreateInfo cinfo = {.sType = VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO};
    VK(vkCreateCommandPool(device, &cinfo, NULL, &commands));
    VkCommandBufferAllocateInfo cmd_info = {
        .sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, .commandPool = commands, .commandBufferCount = 1,
    };
    VK(vkAllocateCommandBuffers(device, &cmd_info, &cmd));
    VkCommandBufferBeginInfo begin = {.sType = VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO};
    VK(vkBeginCommandBuffer(cmd, &begin));
    if (draw) graphics(argv[1], argv[3], argv[4], probed);
    else if (vram) extract(argv[1], argv[3], probed);
    else compute(argv[1], argv[3], probed);
    vkDestroyCommandPool(device, commands, NULL);
    vkDestroyPipelineLayout(device, layout, NULL);
    vkDestroyDescriptorPool(device, pool, NULL);
    for (int i = 0; i < 2; i++) vkDestroyDescriptorSetLayout(device, layouts[i], NULL);
    vkDestroyDevice(device, NULL);
    vkDestroyInstance(instance, NULL);
    CHECK(fflush(stdout) == 0);
}
