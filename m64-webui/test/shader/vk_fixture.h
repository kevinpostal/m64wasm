#include <vulkan/vulkan.h>
#include "fixture.h"

#define VK(call) CHECK((call) == VK_SUCCESS)

extern VkDevice device;
extern VkCommandBuffer cmd;
extern VkPipelineLayout layout;

// Each fixture is one submit, with host-coherent readback after the fence.
struct Buffer {
    VkBuffer handle;
    VkDeviceMemory memory;
    uint32_t *words;
    size_t size;
};

struct Image {
    VkImage handle;
    VkImageView view;
    VkDeviceMemory memory;
};

struct Image image(VkFormat format, VkExtent3D extent, VkImageUsageFlags usage);
void destroy(struct Image img);
void transition(struct Image img, VkImageLayout from, VkImageLayout to);
void bind_storage_image(VkImageView view);
void extract(const char *name, const char *comp, int probed);
uint32_t memory_type(VkMemoryRequirements req, VkMemoryPropertyFlags flags);
struct Buffer buffer(size_t size);
void release(struct Buffer buf);
VkShaderModule module(const char *path);
void submit(void);
void graphics(const char *name, const char *vert, const char *frag, int probed);
void compute(const char *name, const char *comp, int probed);
void bind_sets(VkPipelineBindPoint point);
void bind_buffer(unsigned set, unsigned index, struct Buffer buf);
void bind_image(VkImageView view, VkSampler sampler);
void bind_texel_buffer(VkBufferView view);
void bind_two_sets(void);
