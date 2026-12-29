#include <assert.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <memalign.h>

static void *allocation;
static int fail;

void *test_malloc(size_t size)
{
    assert(!allocation);
    if (fail)
        return NULL;
    allocation = malloc(size);
    assert(allocation);
    return allocation;
}

void test_free(void *ptr)
{
    assert(ptr && ptr == allocation);
    free(ptr);
    allocation = NULL;
}

static void check_buffer(void *ptr, size_t boundary)
{
    assert(ptr && (uintptr_t)ptr % boundary == 0);
    memset(ptr, 0xa5, 257);
    memalign_free(ptr);
    assert(!allocation);
}

int main(void)
{
    check_buffer(memalign_alloc(128, 257), 128);
#if defined(__x86_64__)
    check_buffer(memalign_alloc_aligned(257), 64);
#else
    check_buffer(memalign_alloc_aligned(257), 32);
#endif
    fail = 1;
    assert(memalign_alloc_aligned(257) == NULL);
    memalign_free(NULL);
    return 0;
}
