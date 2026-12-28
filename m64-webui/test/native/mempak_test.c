#include "mempak.h"

#include <assert.h>
#include <string.h>

int export_save_memory_counter;

enum { BLOCK_SIZE = 32 };

struct storage
{
    uint8_t before[BLOCK_SIZE];
    uint8_t data[MEMPAK_SIZE];
    uint8_t after[BLOCK_SIZE];
    uint8_t saved[MEMPAK_SIZE];
    unsigned saves;
};

static void save(void *user_data)
{
    struct storage *storage = user_data;
    memcpy(storage->saved, storage->data, MEMPAK_SIZE);
    storage->saves++;
}

static void check_guards(const struct storage *storage)
{
    for (size_t i = 0; i < BLOCK_SIZE; ++i) {
        assert(storage->before[i] == 0xa5);
        assert(storage->after[i] == 0x5a);
    }
}

int main(void)
{
    struct storage storage = {0};
    struct mempak pak;
    uint8_t block[BLOCK_SIZE], readback[BLOCK_SIZE];
    const uint8_t zeros[BLOCK_SIZE] = {0};

    memset(storage.before, 0xa5, BLOCK_SIZE);
    memset(storage.after, 0x5a, BLOCK_SIZE);
    memset(storage.data, 0xff, MEMPAK_SIZE);
    format_mempak(storage.data);
    check_guards(&storage);
    assert(storage.data[0] == 0x81 && storage.data[1] == 0x01);
    for (size_t i = 0x102; i < MEMPAK_SIZE; i += 2) {
        assert(storage.data[i] == 0 && storage.data[i + 1] == 3);
    }

    init_mempak(&pak, &storage, save, storage.data);
    for (size_t i = 0; i < BLOCK_SIZE; ++i)
        block[i] = (uint8_t)(0x80 + i);
    mempak_write_command(&pak, 0x7fe0, block, BLOCK_SIZE);
    assert(storage.saves == 1);
    assert(memcmp(storage.saved + 0x7fe0, block, BLOCK_SIZE) == 0);
    assert(export_save_memory_counter == 30);
    memset(readback, 0, BLOCK_SIZE);
    mempak_read_command(&pak, 0x7fe0, readback, BLOCK_SIZE);
    assert(memcmp(readback, block, BLOCK_SIZE) == 0);
    check_guards(&storage);

    export_save_memory_counter = 0;
    mempak_write_command(&pak, 0x8000, zeros, BLOCK_SIZE);
    mempak_read_command(&pak, 0x8000, readback, BLOCK_SIZE);
    assert(memcmp(readback, zeros, BLOCK_SIZE) == 0);
    assert(storage.saves == 1);
    assert(export_save_memory_counter == 0);
    assert(memcmp(storage.data, storage.saved, MEMPAK_SIZE) == 0);
    check_guards(&storage);
    return 0;
}
