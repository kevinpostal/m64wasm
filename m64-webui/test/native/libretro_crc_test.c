#include <assert.h>
#include <stdint.h>
#include <stddef.h>

void CRC_BuildTable(void);
uint32_t CRC_Calculate(void *buffer, uint32_t count);

int main(void)
{
    char check[] = "123456789";
    uint8_t binary[] = { 0x00, 0xff, 0x80, 0x7f };
    CRC_BuildTable();
    assert(CRC_Calculate(check, sizeof(check) - 1) == UINT32_C(0xcbf43926));
    assert(CRC_Calculate(binary, sizeof(binary)) == UINT32_C(0x64e51f17));
    assert(CRC_Calculate(NULL, 0) == 0);
    return 0;
}
