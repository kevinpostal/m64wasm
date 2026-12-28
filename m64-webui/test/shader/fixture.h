#include <stdio.h>
#include <stdlib.h>
#include <stdint.h>
#include <string.h>

#define CHECK(ok) do { if (!(ok)) { \
    fprintf(stderr, "%s:%d: %s failed\n", __FILE__, __LINE__, #ok); exit(1); \
} } while (0)

static inline void *load(const char *path, size_t *length)
{
    FILE *f = fopen(path, "rb");
    CHECK(f && fseek(f, 0, SEEK_END) == 0);
    long size = ftell(f);
    CHECK(size > 0);
    rewind(f);
    char *bytes = malloc(size + 1);
    CHECK(bytes && fread(bytes, 1, size, f) == (size_t)size);
    CHECK(fclose(f) == 0);
    bytes[size] = 0;
    if (length) *length = size;
    return bytes;
}

static inline void emit(const void *data, size_t size)
{
    CHECK(fwrite(data, 1, size, stdout) == size);
}
