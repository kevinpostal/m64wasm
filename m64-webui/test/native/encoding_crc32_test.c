#include <stddef.h>
#include <encodings/crc32.h>
#include <assert.h>

int main(void)
{
    const uint8_t check[] = "123456789";
    assert(encoding_crc32(0, check, 9) == 0xcbf43926);
    uint32_t prefix = encoding_crc32(0, check, 4);
    assert(encoding_crc32(prefix, check + 4, 0) == prefix);
    assert(encoding_crc32(prefix, check + 4, 5) == 0xcbf43926);
    return 0;
}
