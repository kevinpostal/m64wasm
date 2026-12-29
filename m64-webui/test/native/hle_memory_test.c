/* Unit tests for mupen64plus-rsp-hle/src/hle_memory.c (and the inline
 * helpers/macros in its memory.h).
 *
 * memory.h translates a logical RSP address to a host pointer by XOR-ing
 * the address with a byte-swap constant (S8=3, S16=2 on little-endian
 * hosts, 0 on big-endian hosts, see memory.h).  load_u8/load_u16 walk
 * logical addresses incrementing by 1/2, store_u16 likewise.  Expected
 * vectors below are spelled out per byte order; all u16/u32 accesses use
 * even/4-aligned logical addresses so the test is also UBSan-clean.
 *
 * NOTE: dram_store_u8 was removed from memory.h: it expanded to a
 * store_u8 that was neither declared nor defined, and had no callers.
 */
#include "memory.h"

#include <assert.h>
#include <string.h>

#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__
#define TEST_BE 1
#else
#define TEST_BE 0
#endif

struct guarded
{
    uint8_t pre[8];
    uint8_t buf[64];
    uint8_t post[8];
};

static void check_guards(const struct guarded *g)
{
    for (size_t i = 0; i < sizeof g->pre; ++i)
        assert(g->pre[i] == 0xa5);
    for (size_t i = 0; i < sizeof g->post; ++i)
        assert(g->post[i] == 0x5a);
}

static void test_align_and_task_constants(void)
{
    assert(align(0, 1) == 0);
    assert(align(5, 1) == 5);
    assert(align(0, 16) == 0);
    assert(align(1, 16) == 16);
    assert(align(15, 16) == 16);
    assert(align(16, 16) == 16);
    assert(align(17, 16) == 32);
    assert(align(3, 4) == 4);
    assert(align(4, 4) == 4);
    assert(align(5, 4) == 8);
    assert(align(0xfff, 16) == 0x1000);
    assert(align(0x1000, 16) == 0x1000);
    assert(align(0x8000, 0x8000) == 0x8000);

    /* DMEM task-field offsets the decoders read through dmem_u32. */
    assert(TASK_TYPE == 0xfc0);
    assert(TASK_FLAGS == 0xfc4);
    assert(TASK_UCODE_BOOT == 0xfc8);
    assert(TASK_UCODE == 0xfd0);
    assert(TASK_DRAM_STACK == 0xfe0);
    assert(TASK_OUTPUT_BUFF == 0xfe8);
    assert(TASK_DATA_PTR == 0xff0);
    assert(TASK_DATA_SIZE == 0xff4);
    assert(TASK_YIELD_DATA_PTR == 0xff8);
    assert(TASK_YIELD_DATA_SIZE == 0xffc);
}

static void test_load_u8(void)
{
    struct guarded g;
    uint8_t dst[16];

    memset(g.pre, 0xa5, sizeof g.pre);
    memset(g.post, 0x5a, sizeof g.post);
    for (size_t i = 0; i < sizeof g.buf; ++i)
        g.buf[i] = (uint8_t)(0x10 + i);

    /* Zero count is a no-op in both directions. */
    memset(dst, 0xee, sizeof dst);
    load_u8(dst, g.buf, 0, 0);
    for (size_t i = 0; i < sizeof dst; ++i)
        assert(dst[i] == 0xee);

    load_u8(dst, g.buf, 0, 8);
#if TEST_BE
    {
        const uint8_t want[8] = {0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17};
        assert(memcmp(dst, want, sizeof want) == 0);
    }
#else
    /* Logical 0..7 XOR 3 -> raw 3,2,1,0,7,6,5,4. */
    {
        const uint8_t want[8] = {0x13, 0x12, 0x11, 0x10, 0x17, 0x16, 0x15, 0x14};
        assert(memcmp(dst, want, sizeof want) == 0);
    }
#endif
    load_u8(dst, g.buf, 8, 4);
#if TEST_BE
    assert(dst[0] == 0x18 && dst[1] == 0x19 && dst[2] == 0x1a && dst[3] == 0x1b);
#else
    /* Logical 8..11 XOR 3 -> raw 11,10,9,8. */
    assert(dst[0] == 0x1b && dst[1] == 0x1a && dst[2] == 0x19 && dst[3] == 0x18);
#endif
    /* Last logical byte of the buffer: raw 60 on LE, 63 on BE. */
    load_u8(dst, g.buf, 63, 1);
#if TEST_BE
    assert(dst[0] == 0x4f);
#else
    assert(dst[0] == 0x4c);
#endif
    check_guards(&g);
}

static void test_load_u16(void)
{
    struct guarded g;
    uint16_t dst[8];

    memset(g.pre, 0xa5, sizeof g.pre);
    memset(g.post, 0x5a, sizeof g.post);
    for (size_t i = 0; i < sizeof g.buf; ++i)
        g.buf[i] = (uint8_t)i;

    for (size_t i = 0; i < 8; ++i)
        dst[i] = 0xeeee;
    load_u16(dst, g.buf, 0, 0);
    for (size_t i = 0; i < 8; ++i)
        assert(dst[i] == 0xeeee);

    load_u16(dst, g.buf, 0, 4);
#if TEST_BE
    {
        const uint16_t want[4] = {0x0001, 0x0203, 0x0405, 0x0607};
        assert(memcmp(dst, want, sizeof want) == 0);
    }
#else
    /* Logical 0,2,4,6 XOR 2 -> raw offsets 2,0,6,4, read little-endian. */
    {
        const uint16_t want[4] = {0x0302, 0x0100, 0x0706, 0x0504};
        assert(memcmp(dst, want, sizeof want) == 0);
    }
#endif
    load_u16(dst, g.buf, 8, 2);
#if TEST_BE
    assert(dst[0] == 0x0809 && dst[1] == 0x0a0b);
#else
    /* Logical 8,10 -> raw 10,8. */
    assert(dst[0] == 0x0b0a && dst[1] == 0x0908);
#endif
    check_guards(&g);
}

static void test_store_u16(void)
{
    struct guarded g;
    const uint16_t src[4] = {0x1234, 0xabcd, 0x0001, 0xff00};
    uint16_t back[4];

    memset(g.pre, 0xa5, sizeof g.pre);
    memset(g.post, 0x5a, sizeof g.post);
    memset(g.buf, 0, sizeof g.buf);

    store_u16(g.buf, 0, src, 0);
    for (size_t i = 0; i < sizeof g.buf; ++i)
        assert(g.buf[i] == 0);

    store_u16(g.buf, 0, src, 4);
#if TEST_BE
    {
        const uint8_t want[8] = {0x12, 0x34, 0xab, 0xcd, 0x00, 0x01, 0xff, 0x00};
        assert(memcmp(g.buf, want, sizeof want) == 0);
    }
#else
    /* Logical 0,2,4,6 -> raw 2,0,6,4, each stored little-endian. */
    {
        const uint8_t want[8] = {0xcd, 0xab, 0x34, 0x12, 0x00, 0xff, 0x01, 0x00};
        assert(memcmp(g.buf, want, sizeof want) == 0);
    }
#endif
    for (size_t i = 8; i < sizeof g.buf; ++i)
        assert(g.buf[i] == 0);

    load_u16(back, g.buf, 0, 4);
    assert(memcmp(back, src, sizeof src) == 0);

    /* Offset store touches only its own swapped pair. */
    {
        const uint16_t one = 0xbeef;
#if TEST_BE
        store_u16(g.buf, 16, &one, 1);
        assert(g.buf[16] == 0xbe && g.buf[17] == 0xef);
#else
        store_u16(g.buf, 16, &one, 1);
        assert(g.buf[18] == 0xef && g.buf[19] == 0xbe);
#endif
        assert(g.buf[15] == 0 && g.buf[20] == 0);
    }
    check_guards(&g);
}

static void test_hle_macros_and_masking(void)
{
    static unsigned char dram[0x10000];
    static unsigned char dmem[0x1000];
    static struct hle_t hle;
    uint16_t dst16[4];
    uint32_t dst32[4];
    const uint32_t words[2] = {0x11223344u, 0xaabbccddu};
    uint32_t back32[2];

    hle.dram = dram;
    hle.dmem = dmem;
    memset(dram, 0, sizeof dram);
    memset(dmem, 0, sizeof dmem);
    for (size_t i = 0; i < 64; ++i)
        dram[i] = (uint8_t)i;

    /* u8/u16/u32 pointer macros agree with the XOR translation. */
#if TEST_BE
    assert(*u8(dram, 5) == 5);
    assert(*u16(dram, 4) == 0x0405);
#else
    assert(*u8(dram, 5) == 6);        /* raw 5^3 = 6  */
    assert(*u16(dram, 4) == 0x0706);  /* raw 4^2 = 6  */
#endif
    {
        uint32_t raw;
        memcpy(&raw, dram + 8, sizeof raw);
        assert(*u32(dram, 8) == raw);
        assert(dram_u32(&hle, 8) == (uint32_t *)(dram + 8));
        assert(dmem_u32(&hle, TASK_DATA_PTR) == (uint32_t *)(dmem + 0xff0));
        /* dmem_u8/dmem_u16: pointer identity and dereference agree with
         * the u8/u16 XOR translation applied to DMEM. */
        assert(dmem_u8(&hle, 5) == (uint8_t *)(dmem + (TEST_BE ? 5 : 6)));
        assert(dmem_u16(&hle, 4) == (uint16_t *)(dmem + (TEST_BE ? 4 : 6)));
        assert(*dmem_u8(&hle, 5) == *u8(dmem, 5));
        assert(*dmem_u16(&hle, 4) == *u16(dmem, 4));
        /* Write through dmem_u16, read back through dmem_load_u16. */
        *dmem_u16(&hle, 0x10) = 0xBEEF;
        {
            uint16_t v = 0;
            dmem_load_u16(&hle, &v, 0x10, 1);
            assert(v == 0xBEEF);
        }
    }

    /* DMEM/DRAM load macros mask the address (0xfff / 0xffffff). */
    load_u16(dst16, dram, 8, 2);
    dram_load_u16(&hle, dst16 + 2, 0x1000008u, 2);
    assert(dst16[2] == dst16[0] && dst16[3] == dst16[1]);

    memcpy(dmem + 0xff0, words, sizeof words);
    dmem_load_u32(&hle, dst32, 0x1ff0u, 2);
    assert(dst32[0] == words[0] && dst32[1] == words[1]);

    /* u32 store/load macros are plain memcpy at the raw offset. */
    dram_store_u32(&hle, words, 0x1000040u, 2);
    assert(memcmp(dram + 0x40, words, sizeof words) == 0);
    dram_load_u32(&hle, back32, 0x40, 2);
    assert(memcmp(back32, words, sizeof words) == 0);
    dmem_store_u32(&hle, words, 0xff8, 2);
    assert(memcmp(dmem + 0xff8, words, sizeof words) == 0);

    /* Masked u16 stores land on the swapped pair only. */
    {
        const uint16_t v = 0xcafe;
        dram_store_u16(&hle, &v, 0x2000010u, 1);
#if TEST_BE
        assert(dram[16] == 0xca && dram[17] == 0xfe);
#else
        assert(dram[18] == 0xfe && dram[19] == 0xca);
#endif
        dmem_store_u16(&hle, &v, 0x1010u, 1);
#if TEST_BE
        assert(dmem[16] == 0xca && dmem[17] == 0xfe);
#else
        assert(dmem[18] == 0xfe && dmem[19] == 0xca);
#endif
    }

    /* dmem_load_u8 / dram_load_u8 walk the XOR-swapped bytes. */
    {
        uint8_t b[4];
        for (size_t i = 0; i < 16; ++i)
            dmem[i] = (uint8_t)i;
        dmem_load_u8(&hle, b, 0x1000u, 4);
#if TEST_BE
        assert(b[0] == 0 && b[1] == 1 && b[2] == 2 && b[3] == 3);
#else
        assert(b[0] == 3 && b[1] == 2 && b[2] == 1 && b[3] == 0);
#endif
        dram_load_u8(&hle, b, 0x1000000u, 4);
#if TEST_BE
        assert(b[0] == 0 && b[1] == 1 && b[2] == 2 && b[3] == 3);
#else
        assert(b[0] == 3 && b[1] == 2 && b[2] == 1 && b[3] == 0);
#endif
    }
}

int main(void)
{
    extern unsigned int (*const hle_align)(unsigned int, unsigned);
    assert(hle_align(0, 4) == 0 && hle_align(1, 4) == 4);
    assert(hle_align(4, 4) == 4 && hle_align(5, 4) == 8);
    assert(hle_align(5, 16) == 16 && hle_align(0xfff, 16) == 0x1000);
    test_align_and_task_constants();
    test_load_u8();
    test_load_u16();
    test_store_u16();
    test_hle_macros_and_masking();
    return 0;
}
