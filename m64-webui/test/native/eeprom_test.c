#include "eeprom.h"
#include "api/callbacks.h"
#include <assert.h>
#include <string.h>

int export_save_memory_counter;
static unsigned warnings;

void DebugMessage(int level, const char *message, ...)
{
    assert(level == M64MSG_WARNING && message != NULL);
    warnings++;
}

static void persist(void *user)
{
    ++*(unsigned *)user;
}

int main(void)
{
    struct eeprom chip;
    unsigned saves = 0;
    uint8_t bytes[512 + 1] = {0};
    format_eeprom(bytes, 512);
    for (int i = 0; i < 512; i++)
        assert(bytes[i] == 0xff);
    assert(bytes[512] == 0);
    init_eeprom(&chip, &saves, persist, bytes, 512, 0x8000);
    const uint8_t expected[][4] = {
        {0x40, 9, 9, 9}, {0x41, 0, 9, 9}, {0x42, 0, 0x80, 9},
        {3, 0, 0x80, 0}, {0x47, 0, 0x80, 0}
    };
    const uint8_t sizes[] = {0, 1, 2, 3, 7};
    for (size_t i = 0; i < sizeof sizes; ++i) {
        uint8_t reply[] = {1, sizes[i], 0, 9, 9, 9};
        eeprom_status_command(&chip, reply);
        assert(reply[1] == expected[i][0]);
        assert(memcmp(reply + 3, expected[i] + 1, 3) == 0);
    }
    uint8_t write[] = {10, 1, 5, 63, 0, 1, 2, 3, 4, 5, 6, 0xff};
    uint8_t read[12] = {2, 8, 4, 63};
    eeprom_write_command(&chip, write);
    assert(saves == 1 && export_save_memory_counter == 30 && warnings == 0);
    assert(memcmp(bytes + 504, write + 4, 8) == 0);
    eeprom_read_command(&chip, read);
    assert(memcmp(read + 4, write + 4, 8) == 0);
    export_save_memory_counter = 0;
    write[3] = read[3] = 64;
    memset(write + 4, 0xab, 8);
    eeprom_write_command(&chip, write);
    assert(warnings == 1 && saves == 1 && export_save_memory_counter == 0 && bytes[512] == 0);
    eeprom_read_command(&chip, read);
    assert(warnings == 2 && memcmp(read + 4, bytes + 504, 8) == 0);
    return 0;
}
