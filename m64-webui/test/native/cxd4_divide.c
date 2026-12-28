#define LIBRETRO
#include "vu/vu.h"

#include <assert.h>
#include <string.h>

enum {
    RCP = 0x30, RCPL, RCPH, MOV, RSQ, RSQL, RSQH, NOP
};

static const i16 high[N] = {1, -2, 3, -4, 5, -6, 7, -8};
static const i16 middle[N] = {-9, 10, -11, 12, -13, 14, -15, 16};
static const i16 destination[N] = {20, 21, 22, 23, 24, 25, 26, 27};

static void check_state(const i16 *low, u16 lane6)
{
    for (int i = 0; i < N; ++i) {
        u16 expected = i == 6 ? lane6 : (u16)destination[i];
        assert((u16)VR[28][i] == expected);
        assert((u16)V_result[i] == expected);
        assert(VACC_L[i] == low[i]);
    }
    assert(memcmp(VACC_H, high, sizeof(high)) == 0);
    assert(memcmp(VACC_M, middle, sizeof(middle)) == 0);
    assert(get_VCO() == 0xa153);
    assert(get_VCC() == 0xb624);
    assert(get_VCE() == 0x95);
}

/* vd = v28[6], vt = v19[5]. The scalar unit reads the register file,
 * while the accumulator receives the decoder's broadcast operand. */
static void scalar(unsigned op, i16 input, u16 expected)
{
    i16 broadcast[N] = {input, input, input, input, input, input, input, input};
    VR[19][5] = input;
    memcpy(VR[28], destination, sizeof(destination));
    memcpy(V_result, high, sizeof(high));
    memcpy(VACC_L, middle, sizeof(middle));
    inst_word = 0x4a000000u | (13u << 21) | (19u << 16) | (6u << 11) | (28u << 6) | op;
    COP2_C2[op](VR[6], broadcast);
    check_state(broadcast, expected);
    assert(VR[19][5] == input);
}

static void nop(unsigned vt)
{
    memcpy(VR[28], destination, sizeof(destination));
    memcpy(V_result, high, sizeof(high));
    memcpy(VACC_L, middle, sizeof(middle));
    inst_word = 0x4a000000u | (vt << 16) | (6u << 11) | (28u << 6) | NOP;
    COP2_C2[NOP](VR[6], VR[vt]);
    check_state(middle, destination[6]);
}

/* A high instruction returns the previous result, not its own operand.
 * Leave a nonzero high half pending: the next single must ignore it. */
static void single(unsigned op, i16 input, u32 expected)
{
    scalar(op, input, (u16)expected);
    scalar(RCPH, 1, expected >> 16);
}

void test_cxd4_divide(void)
{
    memcpy(VACC_H, high, sizeof(high));
    memcpy(VACC_M, middle, sizeof(middle));
    memcpy(VR[6], high, sizeof(high));
    memcpy(VR[19], middle, sizeof(middle));
    set_VCO(0xa153);
    set_VCC(0xb624);
    set_VCE(0x95);

    /* Q31 estimates, including the special results for zero and -32768. */
    single(RCP, 1, 0x7fffc000);
    single(RCP, -1, 0x80003fff);
    single(RCP, 32767, 0x00010040);
    single(RCP, -32768, 0xffff0000);
    single(RSQ, 0, 0x7fffffff);
    single(RSQ, 2, 0x5a824000);
    single(RSQ, 4, 0x3fffe000);
    single(RSQ, -32768, 0xffff0000);

    /* Both low instructions consume the high latch, then revert to signed
     * single precision. The reciprocal and square-root units share it. */
    scalar(RCP, 0, 0xffff);
    scalar(RCPH, 0, 0x7fff);
    scalar(RCPL, 0, 0xffff);
    scalar(RSQH, 0, 0x7fff);
    scalar(RSQL, 0, 0xffff);
    scalar(RSQL, -2, 0xbfff);
    scalar(RCPH, 1, 0xa57d);

    /* Neither VMOV nor VNOP may discard the pending high half. */
    scalar(MOV, 0x1234, 0x1234);
    nop(19);
    nop(6);
    scalar(RCPL, -32768, 0x5555); /* 1 / 0x00018000 */
    scalar(RCPL, -2, 0x1fff);
    scalar(RSQH, -1, 0xc000);
    scalar(RSQL, -2, 0xbfff);     /* 0xfffffffe */
    scalar(RCPH, -1, 0xa57d);

    /* The same low half denotes -32768 or +32768 depending on the high. */
    scalar(RCPL, -32768, 0x0000);
    scalar(RCPH, 0, 0xffff);
    scalar(RCPL, -32768, 0xffff);
    scalar(RSQH, -1, 0x0000);

    /* Below -32768 the magnitude uses one's complement. -65536 and
     * -65537 straddle a reciprocal table boundary. */
    scalar(RCPL, 0, 0x7fdf);
    scalar(RCPH, -2, 0xffff);
    scalar(RCPL, -1, 0x8000);
    scalar(RCPH, 32767, 0xffff);
    scalar(RSQL, -1, 0xb532);    /* INT32_MAX */
    scalar(RSQH, -32768, 0x0000);
    scalar(RSQL, 0, 0x4acd);     /* INT32_MIN */
    scalar(RSQH, 0, 0xffff);
    scalar(RSQL, 0, 0xffff);
}
