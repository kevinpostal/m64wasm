/* Unit tests for mupen64plus-rsp-hle/src/jpeg.c.
 *
 * jpeg.c is a separable TU: it includes only arithmetics.h,
 * hle_external.h, hle_internal.h and memory.h, statically defines its
 * decoder tables (DEFAULT_QTABLE/ZIGZAG/TRANSPOSE/IDCT constants), and
 * needs just HleVerboseMessage/HleWarnMessage from the host plus
 * load_u16/store_u16 from hle_memory.c (linked into this test binary,
 * instrumented separately by the hle_memory unit).  There is no JPEG
 * byte-stream parser in this file: the "stream" is the RSP task layout
 * in DMEM (TASK_FLAGS/TASK_DATA_PTR/...) pointing at a DRAM header
 * {data, #MB, mode, qY, qU, qV} followed by raw macroblock coefficients,
 * which this test builds synthetically below.
 *
 * Vectors use DC-only subblocks.  For a DC-only block the separable IDCT
 * in jpeg.c yields the constant (dc >> 3) in every element (the two 1-D
 * passes each preserve the single DC term, then InverseDCTSubBlock
 * shifts right by 3), which makes every expected output below computable
 * by hand:
 *   std path:  const = clamp_s16(coeff * q) << 4 >> 3 (then rescaled
 *              by RescaleY/RescaleUV for PS0, or raw for PS)
 *   OB path:   const = clip(accumulated_dc * qtable) >> 3, emitted raw
 * GetUYVY/GetRGBA expectations are worked out in each case's comment.
 */
#include "hle_internal.h"
#include "memory.h"

#include <assert.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

/* ---- host callbacks (hle_external.h), captured for assertions ------- */

struct message_log
{
    int verbose;
    int warn;
    int error;
    char last[256];
};

static void capture(void *user_defined, const char *message, va_list ap,
                    int *counter)
{
    struct message_log *log = user_defined;

    (*counter)++;
    if (log) {
        vsnprintf(log->last, sizeof log->last, message, ap);
    }
}

void HleVerboseMessage(void *user_defined, const char *message, ...)
{
    struct message_log *log = user_defined;
    va_list ap;
    va_start(ap, message);
    capture(user_defined, message, ap, &log->verbose);
    va_end(ap);
}

void HleWarnMessage(void *user_defined, const char *message, ...)
{
    struct message_log *log = user_defined;
    va_list ap;
    va_start(ap, message);
    capture(user_defined, message, ap, &log->warn);
    va_end(ap);
}

void HleErrorMessage(void *user_defined, const char *message, ...)
{
    struct message_log *log = user_defined;
    va_list ap;
    va_start(ap, message);
    capture(user_defined, message, ap, &log->error);
    va_end(ap);
}

/* ---- synthetic RSP memory ------------------------------------------- */

enum {
    HEADER_ADDR = 0x100,
    QTABLE_ADDR = 0x800,   /* three 128-byte qtables at +0/+0x40/+0x80 */
    MB_ADDR     = 0x1000,
    DRAM_SIZE   = 0x20000
};

static unsigned char dram[DRAM_SIZE];
static unsigned char dmem[0x1000];
static struct hle_t hle;
static struct message_log log;

static void reset_memory(void)
{
    memset(dram, 0xa5, sizeof dram);
    memset(dmem, 0, sizeof dmem);
    memset(&log, 0, sizeof log);
    hle.dram = dram;
    hle.dmem = dmem;
    hle.user_defined = &log;
}

static void put_u32_dram(unsigned address, uint32_t value)
{
    memcpy(dram + address, &value, sizeof value);
}

static void put_u32_dmem(unsigned address, uint32_t value)
{
    memcpy(dmem + address, &value, sizeof value);
}

/* Write one coefficient at its logical (byte-swapped) DRAM address. */
static void put_u16_logical(unsigned address, int16_t value)
{
    uint16_t v = (uint16_t)value;
    store_u16(dram, address, &v, 1);
}

static uint32_t get_u32_raw(unsigned address)
{
    uint32_t v;
    memcpy(&v, dram + address, sizeof v);
    return v;
}

static uint16_t get_u16_logical(unsigned address)
{
    uint16_t v;
    load_u16(&v, dram, address, 1);
    return v;
}

/* Fill one qtable (64 logical entries) with a constant, [0] overridden. */
static void set_qtable(int which, int16_t fill, int16_t first)
{
    unsigned base = QTABLE_ADDR + which * 0x40;

    for (int i = 0; i < 64; ++i)
        put_u16_logical(base + i * 2, i == 0 ? first : fill);
}

/* Set up the jpeg_decode_std task header in DMEM/DRAM.  The macroblock
 * input area is zeroed (coefficients not set explicitly must be 0, not
 * the 0xa5 sentinel reset_memory pre-fills DRAM with). */
static void setup_std_task(uint32_t flags, uint32_t count, uint32_t mode)
{
    memset(dram + MB_ADDR, 0, (mode == 2 ? 768 : 512) * count);
    put_u32_dmem(TASK_FLAGS, flags);
    put_u32_dmem(TASK_DATA_PTR, HEADER_ADDR);
    put_u32_dram(HEADER_ADDR + 0, MB_ADDR);
    put_u32_dram(HEADER_ADDR + 4, count);
    put_u32_dram(HEADER_ADDR + 8, mode);
    put_u32_dram(HEADER_ADDR + 12, QTABLE_ADDR);
    put_u32_dram(HEADER_ADDR + 16, QTABLE_ADDR + 0x40);
    put_u32_dram(HEADER_ADDR + 20, QTABLE_ADDR + 0x80);
}

/* Write subblock `sb` of the macroblock at `mb_addr` (DC term only). */
static void set_mb_dc(unsigned mb_addr, int sb, int16_t dc)
{
    put_u16_logical(mb_addr + sb * 128, dc);
}

static void set_all_qtables(int16_t fill, int16_t first)
{
    set_qtable(0, fill, first);
    set_qtable(1, fill, first);
    set_qtable(2, fill, first);
}

/* ---- jpeg_decode_std: early exits ----------------------------------- */

static void test_std_yielding_rejected(void)
{
    reset_memory();
    setup_std_task(3, 1, 0); /* TASK_FLAGS bit0 set */

    jpeg_decode_PS0(&hle);

    assert(log.verbose == 0);
    assert(log.warn == 1);
    assert(log.error == 0);
    assert(strstr(log.last, "task yielding not implemented") != NULL);
    assert(dram[MB_ADDR] == 0); /* setup zeroed it; nothing emitted */
}

static void test_std_invalid_mode_rejected(void)
{
    reset_memory();
    setup_std_task(0, 1, 1);

    jpeg_decode_PS(&hle);

    assert(log.verbose == 1);
    assert(log.warn == 1);
    assert(strstr(log.last, "invalid mode 1") != NULL);
    assert(dram[MB_ADDR] == 0);
}

static void test_std_zero_macroblocks(void)
{
    reset_memory();
    setup_std_task(0, 0, 2);
    set_all_qtables(16, 16);

    jpeg_decode_PS(&hle);

    assert(log.verbose == 1);
    assert(log.warn == 0);
    assert(dram[MB_ADDR] == 0xa5);
}

/* ---- jpeg_decode_PS0 (rescaled YUV, mode 0) -------------------------- */

/* Zero coefficients: RescaleY(0) = ((0x800 * 0xdb0) >> 16) + 0x10 = 125,
 * RescaleUV(0) = 0x80 = 128, so every UYVY word is 0x807d807d.  Mode 0
 * emits 8 lines x 8 words at 32-byte strides (256 bytes total). */
static void test_ps0_mode0_zero(void)
{
    reset_memory();
    setup_std_task(0, 1, 0);
    set_all_qtables(16, 16);

    jpeg_decode_PS0(&hle);

    assert(log.verbose == 1 && log.warn == 0);
    for (int i = 0; i < 64; ++i)
        assert(get_u32_raw(MB_ADDR + i * 4) == 0x807d807du);
    assert(dram[MB_ADDR + 256] == 0);
}

/* DC vectors, q = 16 everywhere (std const = coeff*16 << 4 >> 3 = coeff*32):
 *   sb0 coeff   64 ->  2048 (clamp_s12 high)  RescaleY  -> 234 (0xea)
 *   sb1 coeff  -80 -> -2560 (clamp_s12 low)   RescaleY  ->  16 (0x10)
 *   sb2 coeff   96 ->  3072 (clamp_s12 high)  RescaleUV -> 239 (0xef)
 *   sb3 coeff  -32 -> -1024 (in range)        RescaleUV ->  72 (0x48)
 * RescaleY(2032)  = ((4080 * 0xdb0) >> 16) + 0x10 = 218 + 16 = 234
 * RescaleY(-2048) = 16
 * RescaleUV(2032) = ((2032 * 0xe00) >> 16) + 0x80 = 111 + 128 = 239
 * RescaleUV(-1024)= ((-1024 * 0xe00) >> 16) + 0x80 = -56 + 128 = 72
 * Words 0..3 of each line pair sb0 with itself, words 4..7 pair sb1:
 * 0xEFEA48EA and 0xEF104810 respectively. */
static void test_ps0_mode0_dc_rescale(void)
{
    reset_memory();
    setup_std_task(0, 1, 0);
    set_all_qtables(16, 16);
    set_mb_dc(MB_ADDR, 0, 64);
    set_mb_dc(MB_ADDR, 1, -80);
    set_mb_dc(MB_ADDR, 2, 96);
    set_mb_dc(MB_ADDR, 3, -32);

    jpeg_decode_PS0(&hle);

    assert(log.warn == 0);
    for (int i = 0; i < 64; ++i) {
        uint32_t want = (i % 8 < 4) ? 0xefea48eau : 0xef104810u;
        assert(get_u32_raw(MB_ADDR + i * 4) == want);
    }
}

/* clamp_s16 saturation inside MultSubBlocks (shift 4): coeff*q = 100000
 * clamps to 32767, <<4 truncated to int16_t is -16, IDCT const -2,
 * RescaleY(-2) = ((2046 * 0xdb0) >> 16) + 0x10 = 109 + 16 = 125 (the zero
 * value), so sb0 words equal the zero word.  sb1: -32 * 1000 = -32000
 * (no clamp), <<4 truncates to 12288, IDCT const 1536,
 * RescaleY(1536) = ((3584 * 0xdb0) >> 16) + 0x10 = 191 + 16 = 207.
 * U/V stay zero (128): sb0 words 0x807d807d, sb1 words 0x80cf80cf.
 * (The shift is performed in unsigned arithmetic in MultSubBlocks, so
 * these wrapped patterns are well-defined.) */
static void test_ps0_mode0_mult_clamp(void)
{
    reset_memory();
    setup_std_task(0, 1, 0);
    set_qtable(0, 16, 1000);
    set_qtable(1, 16, 16);
    set_qtable(2, 16, 16);
    set_mb_dc(MB_ADDR, 0, 100);
    set_mb_dc(MB_ADDR, 1, -32);

    jpeg_decode_PS0(&hle);

    for (int i = 0; i < 64; ++i) {
        uint32_t want = (i % 8 < 4) ? 0x807d807du : 0x80cf80cfu;
        assert(get_u32_raw(MB_ADDR + i * 4) == want);
    }
}

/* ---- jpeg_decode_PS (raw RGBA) --------------------------------------- */

/* Zero coefficients, no transforms: y=u=v=0, fY = 2048 ->
 * r=g=b = clamp_RGBA_component(2048) = 2048 & 0xf80 = 2048,
 * pixel = (2048 << 4) | (2048 >> 1) | (2048 >> 6) | 1 = 0x8421.
 * Mode 2 emits 16 tile lines of 16 pixels (512 bytes). */
static void test_ps_mode2_zero(void)
{
    reset_memory();
    setup_std_task(0, 1, 2);
    set_all_qtables(16, 16);

    jpeg_decode_PS(&hle);

    assert(log.verbose == 1 && log.warn == 0);
    for (int i = 0; i < 256; ++i)
        assert(get_u16_logical(MB_ADDR + i * 2) == 0x8421);
    assert(dram[MB_ADDR + 512] == 0);
}

/* DC vectors (const = coeff * 32), u=v=0 so r=g=b=clamp(y + 2048):
 *   sb0  2048 -> 4096 > 0xff0 -> 0xff0 -> pixel 0xffff
 *   sb1 -2560 -> -512  < 0    -> 0     -> pixel 0x0001
 *   sb2     0 -> 2048         -> 2048  -> pixel 0x8421
 *   sb3  1024 -> 3072         -> 3072 & 0xf80 = 3072 -> pixel 0xc631
 * Mode 2 emit order: for i<4 the emits draw (sb0 rows, sb1 rows), for
 * i>=4 (sb2 rows, sb3 rows); each emit writes 16 pixels = A x8 then B x8
 * because EmitRGBATileLine pairs y with y+64.  Output is in groups of
 * 32 pixels: [A x8, B x8, A x8, B x8]. */
static void test_ps_mode2_dc_clamp_rgba(void)
{
    static const uint16_t want_ab[2][2] = {{0xffff, 0x0001}, {0x8421, 0xc631}};

    reset_memory();
    setup_std_task(0, 1, 2);
    set_all_qtables(16, 16);
    set_mb_dc(MB_ADDR, 0, 64);
    set_mb_dc(MB_ADDR, 1, -80);
    set_mb_dc(MB_ADDR, 2, 0);
    set_mb_dc(MB_ADDR, 3, 32);

    jpeg_decode_PS(&hle);

    for (int group = 0; group < 8; ++group) {
        int half = group >= 4;
        for (int pos = 0; pos < 32; ++pos) {
            int b = (pos / 8) % 2;
            uint16_t want = want_ab[half][b];
            assert(get_u16_logical(MB_ADDR + (group * 32 + pos) * 2) == want);
        }
    }
}

/* Chroma terms of GetRGBA with y = 0, u = 2048 (coeff 64), v = -2560
 * (coeff -80):
 *   r = (int)(2048 + 1.4025 * -2560)                 = -1542 -> clamp 0
 *   g = (int)(2048 - 0.3443 * 2048 - 0.7144 * -2560) =  3171
 *       -> 3171 & 0xf80 = 3072
 *   b = (int)(2048 + 1.7729 * 2048)                  =  5678 -> clamp 0xff0
 *   pixel = (0 << 4) | (3072 >> 1) | (0xff0 >> 6) | 1 = 0x063f */
static void test_ps_mode2_chroma(void)
{
    reset_memory();
    setup_std_task(0, 1, 2);
    set_all_qtables(16, 16);
    set_mb_dc(MB_ADDR, 4, 64);   /* U subblock in mode 2 */
    set_mb_dc(MB_ADDR, 5, -80);  /* V subblock in mode 2 */

    jpeg_decode_PS(&hle);

    for (int i = 0; i < 256; ++i)
        assert(get_u16_logical(MB_ADDR + i * 2) == 0x063f);
}

/* ---- jpeg_decode_OB --------------------------------------------------- */

static void setup_ob_task(uint32_t count, int32_t qscale)
{
    memset(dram + MB_ADDR, 0, 768 * count);
    put_u32_dmem(TASK_DATA_PTR, MB_ADDR);
    put_u32_dmem(TASK_DATA_SIZE, count);
    put_u32_dmem(TASK_YIELD_DATA_SIZE, (uint32_t)qscale);
}

/* Expected UYVY word when a constant subblock of value y (already
 * clamped by clamp_u8) is paired with itself; u/v are constants too. */
static uint32_t uyvy_word(uint32_t y, uint32_t u, uint32_t v)
{
    return (u << 24) | (y << 16) | (v << 8) | y;
}

/* qscale = 0 (qtable skipped, MultSubBlocks not called), two macroblocks
 * exercising DC accumulation across subblocks and macroblocks:
 *   y_dc: MB0 sb0 +96, sb1 -32, sb2 0, sb3 +64  -> 96, 64, 64, 128
 *         MB1 sb0 -64, sb1 0, sb2 0, sb3 -192   -> 64, 64, 64, -128
 *   u_dc: MB0 +64 -> 64;  MB1 -32 -> 32
 *   v_dc: MB0 -64 -> -64; MB1 +96 -> 32
 * IDCT consts (dc >> 3): MB0 y = 12, 8, 8, 16, u = 8, v = -8 -> clamp_u8 0
 *                        MB1 y = 8, 8, 8, -16, u = 4, v = 4 (clamp_u8(-16)=0)
 * Mode 2 emission (as in test_ps_mode2_dc_clamp_rgba): 16 emits of 8
 * words; emit e<8 draws sb0 (words 0..3) then sb1 (words 4..7), e>=8
 * draws sb2 then sb3.  MB1's input/output sits 768 bytes after MB0's. */
static void test_ob_qscale_zero_dc_accumulation(void)
{
    const uint32_t want_mb0[4] = {
        uyvy_word(12, 8, 0), uyvy_word(8, 8, 0),
        uyvy_word(8, 8, 0), uyvy_word(16, 8, 0),
    };
    const uint32_t want_mb1[4] = {
        uyvy_word(8, 4, 4), uyvy_word(8, 4, 4),
        uyvy_word(8, 4, 4), uyvy_word(0, 4, 4),
    };

    reset_memory();
    setup_ob_task(2, 0);
    set_mb_dc(MB_ADDR, 0, 96);
    set_mb_dc(MB_ADDR, 1, -32);
    set_mb_dc(MB_ADDR, 2, 0);
    set_mb_dc(MB_ADDR, 3, 64);
    set_mb_dc(MB_ADDR, 4, 64);
    set_mb_dc(MB_ADDR, 5, -64);
    set_mb_dc(MB_ADDR + 768, 0, -64);
    set_mb_dc(MB_ADDR + 768, 3, -192);
    set_mb_dc(MB_ADDR + 768, 4, -32);
    set_mb_dc(MB_ADDR + 768, 5, 96);

    jpeg_decode_OB(&hle);

    assert(log.verbose == 1 && log.warn == 0);
    assert(strstr(log.last, "qscale=0") != NULL);
    for (int mb = 0; mb < 2; ++mb) {
        const uint32_t *want = mb == 0 ? want_mb0 : want_mb1;
        unsigned base = MB_ADDR + mb * 768;
        for (int emit = 0; emit < 16; ++emit)
            for (int w = 0; w < 8; ++w) {
                int sb = (emit >= 8 ? 2 : 0) + (w >= 4);
                assert(get_u32_raw(base + (emit * 8 + w) * 4) == want[sb]);
            }
    }
    assert(dram[MB_ADDR + 1536] == 0xa5);
}

/* qscale = 3: ScaleSubBlock makes q[0] = 16 * 3 = 48.
 *   y_dc: sb0 +1000 (1000*48 = 48000 -> clamp_s16 32767 -> const 4095)
 *         sb1 -2000 (-1000*48 -> clamp -32768 -> const -4096)
 *         sb2 +2000 (1000 -> 4095), sb3 0 (4095)
 *   u_dc: +1000 -> 4095;  v_dc: -1000 -> -4096
 * clamp_u8: 4095 -> 255, -4096 -> 0. */
static void test_ob_qscale_positive_scale_clamp(void)
{
    reset_memory();
    setup_ob_task(1, 3);
    set_mb_dc(MB_ADDR, 0, 1000);
    set_mb_dc(MB_ADDR, 1, -2000);
    set_mb_dc(MB_ADDR, 2, 2000);
    set_mb_dc(MB_ADDR, 5, -1000);
    set_mb_dc(MB_ADDR, 4, 1000);

    jpeg_decode_OB(&hle);

    assert(strstr(log.last, "qscale=3") != NULL);
    /* e<8: sb0 (4095) then sb1 (-4096); e>=8: sb2 (4095) then sb3 (the
     * +2000 delta restored y_dc to 1000, so also 4095). */
    for (int emit = 0; emit < 16; ++emit)
        for (int w = 0; w < 8; ++w) {
            uint32_t want = (w < 4 || emit >= 8) ? 0xffff00ffu : 0xff000000u;
            assert(get_u32_raw(MB_ADDR + (emit * 8 + w) * 4) == want);
        }
}

/* qscale = -2: RShiftSubBlock makes q[0] = 16 >> 2 = 4.
 *   y_dc: sb0 +64 -> 64*4/8 = 32; sb1 +64 -> 128*4/8 = 64;
 *         sb2 -192 -> -64*4/8 = -32; sb3 0 -> -32
 *   u_dc: -32 -> -16 (clamp_u8 0); v_dc: +48 -> 24
 * Words: sb0 uyvy(32,0,24), sb1 uyvy(64,0,24), sb2/sb3 uyvy(0,0,24). */
static void test_ob_qscale_negative_rshift(void)
{
    const uint32_t want[4] = {
        uyvy_word(32, 0, 24), uyvy_word(64, 0, 24),
        uyvy_word(0, 0, 24), uyvy_word(0, 0, 24),
    };

    reset_memory();
    setup_ob_task(1, -2);
    set_mb_dc(MB_ADDR, 0, 64);
    set_mb_dc(MB_ADDR, 1, 64);
    set_mb_dc(MB_ADDR, 2, -192);
    set_mb_dc(MB_ADDR, 4, -32);
    set_mb_dc(MB_ADDR, 5, 48);

    jpeg_decode_OB(&hle);

    assert(strstr(log.last, "qscale=-2") != NULL);
    for (int emit = 0; emit < 16; ++emit)
        for (int w = 0; w < 8; ++w) {
            int sb = (emit >= 8 ? 2 : 0) + (w >= 4);
            assert(get_u32_raw(MB_ADDR + (emit * 8 + w) * 4) == want[sb]);
        }
}

/* qscale != 0 with zero macroblocks: the qtable is still scaled/shifted
 * (both branches) but nothing is emitted. */
static void test_ob_zero_macroblocks(void)
{
    reset_memory();
    setup_ob_task(0, 5);
    jpeg_decode_OB(&hle);
    assert(log.verbose == 1 && log.warn == 0);
    assert(dram[MB_ADDR] == 0xa5);

    reset_memory();
    setup_ob_task(0, -5);
    jpeg_decode_OB(&hle);
    assert(log.verbose == 1 && log.warn == 0);
    assert(dram[MB_ADDR] == 0xa5);
}

int main(void)
{
    extern int16_t (*const hle_clamp_s16)(int_fast32_t);
    extern int32_t (*const hle_vmulf)(int16_t, int16_t);
    assert(hle_clamp_s16(70000) == 32767 && hle_clamp_s16(-70000) == -32768 && hle_clamp_s16(5) == 5);
    assert(hle_vmulf(16384, 16384) == 8192 && hle_vmulf(0, 12345) == 0);
    assert(hle_vmulf(-16384, 16384) == -8192 && hle_vmulf(32767, 32767) == 32766);
    test_std_yielding_rejected();
    test_std_invalid_mode_rejected();
    test_std_zero_macroblocks();
    test_ps0_mode0_zero();
    test_ps_mode2_zero();
    test_ob_qscale_zero_dc_accumulation();
    test_ob_zero_macroblocks();
    test_ps0_mode0_dc_rescale();
    test_ps0_mode0_mult_clamp();
    test_ps_mode2_dc_clamp_rgba();
    test_ps_mode2_chroma();
    test_ob_qscale_positive_scale_clamp();
    test_ob_qscale_negative_rshift();
    return 0;
}
