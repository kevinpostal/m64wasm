#include "netplay.h"
#include "libretro_memory.h"
#include "main/device.h"
#include "main/main.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

struct device g_dev;
ALIGN(4096, uint32_t g_rdram[RDRAM_MAX_SIZE / 4]);
save_memory_data saved_memory;
unsigned char savestate_buffer[NETPLAY_STATE_BUFFER_SIZE];
static int64_t regs[32], floating[32], hi, lo;
static uint32_t cp0[32], fcr0, fcr31, pc, deadline, llbit;
int64_t *r4300_regs(void) { return regs; }
int64_t *r4300_cp1_regs(void) { return floating; }
int64_t *r4300_mult_hi(void) { return &hi; }
int64_t *r4300_mult_lo(void) { return &lo; }
uint32_t *r4300_cp0_regs(void) { return cp0; }
uint32_t *r4300_cp1_fcr0(void) { return &fcr0; }
uint32_t *r4300_cp1_fcr31(void) { return &fcr31; }
uint32_t *r4300_pc(void) { return &pc; }
uint32_t *r4300_next_interrupt(void) { return &deadline; }
uint32_t *r4300_llbit(void) { return &llbit; }

/* The core owns the leading region. Keep a small, reversible CPU snapshot
 * there; libretro must append and restore the save devices without touching it. */
static unsigned saves, loads;
static int reject_core;
int savestates_save_m64p(unsigned char *data, size_t size)
{
    ++saves;
    assert(size == NETPLAY_CORE_STATE_BUFFER_SIZE);
    if (reject_core) return 0;
    memcpy(data, regs, sizeof regs);
    data[size - 1] = 0xa7;
    return 1;
}
int savestates_load_m64p(const unsigned char *data, size_t size)
{
    ++loads;
    assert(size == NETPLAY_CORE_STATE_BUFFER_SIZE && data[size - 1] == 0xa7);
    if (reject_core) return 0;
    memcpy(regs, data, sizeof regs);
    return 1;
}

static FILE *stream;
static unsigned fail_at, writes, opens, closes;
FILE *save_open(const char *path, const char *mode)
{
    assert(!stream && !strcmp(path, "game.savememory") && !strcmp(mode, "wb"));
    ++opens;
    writes = 0;
    if (!fail_at) return NULL;
    stream = tmpfile();
    assert(stream);
    return stream;
}
size_t save_write(const void *data, size_t size, size_t count, FILE *file)
{
    assert(file == stream && count == 1);
    if (++writes == fail_at) return 0;
    return fwrite(data, size, count, file);
}
int save_close(FILE *file)
{
    assert(file == stream);
    ++closes;
    if (fail_at > 7) {
        assert(ftell(file) == 0x48800);
        rewind(file);
        const int expected[] = {11, 22, 31, 32, 33, 34, 44};
        for (int i = 0; i < 7; ++i) {
            const int length = i == 0 ? 0x800 : i == 6 ? 0x20000 : 0x8000;
            for (int j = 0; j < length; ++j) assert(fgetc(file) == expected[i]);
        }
        assert(fgetc(file) == EOF);
    }
    stream = NULL;
    assert(fclose(file) == 0);
    return fail_at == 8 ? EOF : 0;
}

#define VALUE(part) (((uint64_t)netplay_get_##part##_hash_high() << 32) | netplay_get_##part##_hash_low())
int main(void)
{
    extern uint64_t (*const fingerprint)(const void *, size_t, uint64_t);
    extern uint32_t (*const drive_register)(uint32_t);
    /* Standard XXH64 seed-zero vectors, exercising the 4- and 1-byte tails. */
    assert(fingerprint("", 0, 0) == UINT64_C(0xef46db3751d8e999));
    assert(fingerprint("hello", 5, 0) == UINT64_C(0x26c7827d889f6da3));
    assert(drive_register(0x050004fc) == 0x13f);
    assert(drive_register(0x05000500) == ASIC_DATA);
    assert(drive_register(0x05000548) == ASIC_TEST_PIN_SEL);
    assert(drive_register(0x0500054c) == 0x153);
    g_dev.ri.rdram.dram_size = 0x400000;
    assert(netplay_get_rdram_size() == 0x400000);
    assert(strstr(netplay_get_build_id(), "netplay-v2"));
    const uint32_t size = netplay_get_state_size();
    assert(size == NETPLAY_CORE_STATE_BUFFER_SIZE + 0x48800 && size == retro_serialize_size());
    assert(netplay_get_state_buffer() == (uintptr_t)savestate_buffer);
    regs[7] = -13;
    memset(saved_memory.eeprom, 11, sizeof saved_memory.eeprom);
    memset(saved_memory.sram, 22, sizeof saved_memory.sram);
    for (int i = 0; i < 4; ++i) memset(saved_memory.mempack[i], 31+i, sizeof saved_memory.mempack[i]);
    memset(saved_memory.flashram, 44, sizeof saved_memory.flashram);
    assert(!retro_serialize(NULL, size) && !retro_serialize(savestate_buffer, size - 1));
    assert(!retro_unserialize(NULL, size));
    assert(!netplay_unserialize_state(size - 1) && !netplay_unserialize_state(size + 1));
    netplay_set_frame_active(1);
    assert(!netplay_serialize_state() && !netplay_unserialize_state(size));
    assert(!netplay_corrupt_rdram() && !netplay_write_save_memory());
    assert(!saves && !loads && !opens && g_rdram[1024] == 0);
    netplay_set_frame_active(0);
    reject_core = 1;
    assert(!netplay_serialize_state() && saves == 1 && savestate_buffer[size - 1] == 0);
    reject_core = 0;
    assert(netplay_serialize_state() && saves == 2);
    assert(savestate_buffer[size - 1] == 44 && savestate_buffer[NETPLAY_CORE_STATE_BUFFER_SIZE] == 11);
    const uint64_t original = VALUE(state), cpu = VALUE(cpu), ram = VALUE(rdram);
    const uint64_t save = VALUE(save), rsp = VALUE(rsp);
    assert(original == netplay_state_hash());
    regs[7] = 55;
    saved_memory.eeprom[0] = 99;
    saved_memory.disk[0] = 87;
    reject_core = 1;
    assert(!netplay_unserialize_state(size) && loads == 1);
    assert(regs[7] == 55 && saved_memory.eeprom[0] == 99);
    netplay_refresh_state_hash();
    assert(VALUE(cpu) != cpu && VALUE(save) != save && VALUE(state) != original);
    assert(VALUE(rdram) == ram && VALUE(rsp) == rsp);
    reject_core = 0;
    assert(netplay_unserialize_state(size) && loads == 2);
    assert(regs[7] == -13 && saved_memory.eeprom[0] == 11 && saved_memory.disk[0] == 87);
    assert(VALUE(state) == original && VALUE(cpu) == cpu && VALUE(save) == save);
    assert(netplay_corrupt_rdram() && ((unsigned char *)g_rdram)[0x1000] == 1);
    assert(VALUE(rdram) != ram && VALUE(state) != original && VALUE(cpu) == cpu);
    assert(netplay_corrupt_rdram() && VALUE(state) == original);
    for (fail_at = 0; fail_at <= 8; ++fail_at) {
        assert(!netplay_write_save_memory());
        assert(!stream && opens == fail_at + 1 && closes == fail_at);
        assert(writes == (fail_at == 8 ? 7 : fail_at));
    }
    assert(netplay_write_save_memory() && closes == 9 && !stream);
    return 0;
}
