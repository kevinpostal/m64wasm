#define LIBRETRO
#include "vu/vu.h"
#include "main/rom.h"

#include <assert.h>
#include <string.h>

m64p_rom_header ROM_HEADER;
static unsigned illegal_masks;
static const char *expected_messages[2];
static unsigned pending;

void test_cxd4_divide(void);
void test_cxd4_module(void);
void test_cxd4_multiply(void);
void test_cxd4_select(void);

void expect_cxd4_message(const char *message)
{
    if (message) {
        assert(pending < 2);
        expected_messages[pending++] = message;
    } else {
        assert(pending == 0);
    }
}

void DebugMessage(int level, const char *message, ...)
{
    assert(level == M64MSG_ERROR);
    if (pending) {
        assert(strcmp(message, expected_messages[0]) == 0);
        expected_messages[0] = expected_messages[1];
        --pending;
        return;
    }
    assert(strcmp(message, "VSAW\nIllegal mask.") == 0);
    ++illegal_masks;
}

static const i16 high[N] = {1, 3, 5, 7, 9, 11, 13, 15};
static const i16 middle[N] = {-2, -4, -6, -8, -10, -12, -14, -16};

static void check_state(u16 carry)
{
    assert(get_VCO() == carry);
    assert(get_VCC() == 0x1357);
    assert(get_VCE() == 0xa6);
    assert(memcmp(VACC_H, high, sizeof(high)) == 0);
    assert(memcmp(VACC_M, middle, sizeof(middle)) == 0);
}

static void check_result(const i16 *result, const i16 *low, u16 carry)
{
    for (int i = 0; i < N; ++i) {
        assert(V_result[i] == result[i]);
        assert(VACC_L[i] == low[i]);
    }
    check_state(carry);
}

static void add_with_carry(void)
{
    i16 a[N] = {-1, 32767, -32768, 1, -1, 0, -2, 123};
    i16 b[N] = {1, 1, -32768, -1, 0, 0, 1, -123};
    const i16 sum[N] = {0, -32768, 0, 0, -1, 0, -1, 0};
    set_VCO(0xffff);
    COP2_C2[0x14](a, b); /* VADDC ignores carry-in and clears the high flags. */
    check_result(sum, sum, 0x008d);

    /* VADD consumes those carries. Only the destination saturates. */
    i16 c[N] = {32767, 32767, -32768, -32768, -30000, -32768, 32767, 41};
    i16 d[N] = {0, 1, -1, -2, -30000, 32767, -32768, -9};
    const i16 clamped[N] = {32767, 32767, -32768, -32768, -32768, -1, -1, 33};
    const i16 wrapped[N] = {-32768, -32768, -32768, 32767, 5536, -1, -1, 33};
    COP2_C2[0x10](c, d);
    check_result(clamped, wrapped, 0);

    set_VCO(0xff00);
    COP2_C2[0x10](a, b);
    const i16 signed_sum[N] = {0, 32767, -32768, 0, -1, 0, -1, 0};
    check_result(signed_sum, sum, 0);
}

static void subtract_with_borrow(void)
{
    i16 a[N] = {0, -1, 32767, -32768, 0, 1, -2, 42};
    i16 b[N] = {1, -1, -32768, 32767, 0, -1, -1, 7};
    const i16 difference[N] = {-1, 0, -1, 1, 0, 2, -1, 35};
    set_VCO(0xffff);
    COP2_C2[0x15](a, b); /* VSUBC sets unequal and unsigned borrow separately. */
    check_result(difference, difference, 0xed65);

    /* VSUB must subtract the borrow before, not after, clamping. */
    i16 c[N] = {-32768, 32767, 32767, -32768, 32767, 1, -100, 22000};
    i16 d[N] = {0, -32768, -1, 1, 0, -32768, -1, 30000};
    const i16 clamped[N] = {-32768, 32767, 32767, -32768, 32767, 32767, -100, -8000};
    const i16 wrapped[N] = {32767, -1, 32767, 32767, 32767, -32768, -100, -8000};
    COP2_C2[0x11](c, d);
    check_result(clamped, wrapped, 0);
}

static void absolute_value(void)
{
    i16 sign[N] = {-1, 0, 1, -2, 2, -32768, 32767, 0};
    i16 value[N] = {-42, -99, -31, 32767, 7, -32767, 0, 42};
    const i16 expected[N] = {42, 0, -31, -32767, 7, 32767, 0, 0};
    set_VCO(0x5ab4);
    COP2_C2[0x13](sign, value); /* VABS takes the sign selector from VS. */
    check_result(expected, expected, 0x5ab4);

    value[0] = value[1] = value[2] = -32768;
    const i16 saturated[N] = {32767, 0, -32768, -32767, 7, 32767, 0, 0};
    const i16 wrapped[N] = {-32768, 0, -32768, -32767, 7, 32767, 0, 0};
    COP2_C2[0x13](sign, value);
    check_result(saturated, wrapped, 0x5ab4);
}

static void logical_operations(void)
{
    i16 a[N] = {0, 0, -1, -1, 0x5555, 32767, -32768, 0x1234};
    i16 b[N] = {0, -1, 0, -1, -21846, -32768, -1, 0x0ff0};
    static const u16 expected[][N] = {
        /* VAND  */ {0, 0, 0, 0xffff, 0, 0, 0x8000, 0x0230},
        /* VNAND */ {0xffff, 0xffff, 0xffff, 0, 0xffff, 0xffff, 0x7fff, 0xfdcf},
        /* VOR   */ {0, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0xffff, 0x1ff4},
        /* VNOR  */ {0xffff, 0, 0, 0, 0, 0, 0, 0xe00b},
        /* VXOR  */ {0, 0xffff, 0xffff, 0, 0xffff, 0xffff, 0x7fff, 0x1dc4},
        /* VNXOR */ {0xffff, 0, 0, 0xffff, 0, 0, 0x8000, 0xe23b},
    };
    set_VCO(0x9b23);
    for (size_t op = 0; op < sizeof(expected) / sizeof(expected[0]); ++op) {
        COP2_C2[0x28 + op](a, b);
        for (int i = 0; i < N; ++i) {
            assert((u16)V_result[i] == expected[op][i]);
            assert((u16)VACC_L[i] == expected[op][i]);
        }
        check_state(0x9b23);
    }
}

static void read_accumulator(void)
{
    const i16 low[N] = {-32768, 32767, 0, 42, -18, 17, 16, -1};
    const i16 zero[N] = {0};
    const i16 *slices[] = {high, middle, low};
    memcpy(VACC_L, low, sizeof(low));
    set_VCO(0xb7ea);
    for (unsigned i = 0; i < 3; ++i) {
        inst_word = (8u + i) << 21;
        COP2_C2[0x1d](VR[0], VR[1]); /* VSAW */
        check_result(slices[i], low, 0xb7ea);
    }
    assert(illegal_masks == 0);
    inst_word = 11u << 21;
    COP2_C2[0x1d](VR[0], VR[1]);
    check_result(zero, low, 0xb7ea);
    assert(illegal_masks == 1);
    inst_word = 0;
    COP2_C2[0x1d](VR[0], VR[0]);
    check_result(zero, low, 0xb7ea);
    assert(illegal_masks == 2);
}

int main(void)
{
    memcpy(VACC_H, high, sizeof(high));
    memcpy(VACC_M, middle, sizeof(middle));
    set_VCC(0x1357);
    set_VCE(0xa6);
    add_with_carry();
    subtract_with_borrow();
    absolute_value();
    logical_operations();
    read_accumulator();
    test_cxd4_divide();
    test_cxd4_select();
    test_cxd4_multiply();
    test_cxd4_module();
    expect_cxd4_message(NULL);
    assert(illegal_masks == 2);
    return 0;
}
