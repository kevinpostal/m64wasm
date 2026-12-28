#define LIBRETRO
#include "vu/vu.h"
#include "module.h"
#include "su.h"

#include <assert.h>
#include <string.h>

void CALL cxd4InitiateRSP(RSP_INFO, pu32);
void expect_cxd4_message(const char *message);

#define I(op, rs, rt, imm) (((u32)(op) << 26) | ((rs) << 21) | ((rt) << 16) | (u16)(imm))
#define R(fn, rs, rt, rd, sa) I(0, rs, rt, ((rd) << 11) | ((sa) << 6) | (fn))
#define MT(rt, rd) I(16, 4, rt, (rd) << 11)
#define MF(rt, rd) I(16, 0, rt, (rd) << 11)
#define RUN(program) execute(program, sizeof(program))

static unsigned lists, interrupts;

static void process_list(void)
{
    assert(GET_RCP_REG(DPC_CURRENT_REG) == 0x120 && GET_RCP_REG(DPC_END_REG) == 0x150);
    ++lists;
}

static void check_interrupt(void)
{
    assert(GET_RCP_REG(MI_INTR_REG) == 9);
    ++interrupts;
}

static void execute(const u32 *program, size_t bytes)
{
    const u32 stop = 0xd;
    memcpy(IMEM, program, bytes);
    memcpy(IMEM + bytes, &stop, sizeof(stop));
    GET_RCP_REG(SP_PC_REG) = 0;
    GET_RCP_REG(SP_STATUS_REG) = 0;
    run_task();
    assert(GET_RCP_REG(SP_PC_REG) == 0x04001004 + bytes);
    assert((GET_RCP_REG(SP_STATUS_REG) & 3) == 3 && SR[0] == 0);
}

static void arithmetic(void)
{
    const u32 program[] = {
        I(8, 0, 1, 1), I(9, 0, 2, -2), I(9, 1, 0, 123),
        I(10, 2, 3, -1), I(11, 2, 4, 1), I(12, 2, 5, 0x8001),
        I(13, 0, 6, 0x8001), I(14, 2, 7, 0xffff), I(15, 0, 8, 0x8000),
        R(0, 0, 1, 9, 31), R(2, 0, 2, 10, 1), R(3, 0, 2, 11, 1),
        R(4, 1, 2, 12, 0), R(6, 1, 8, 13, 0), R(7, 1, 8, 14, 0),
        R(32, 1, 2, 15, 0), R(33, 8, 8, 16, 0), R(34, 1, 2, 17, 0), R(35, 2, 1, 18, 0),
        R(36, 6, 2, 19, 0), R(37, 6, 2, 20, 0), R(38, 1, 2, 21, 0), R(39, 1, 8, 22, 0),
        R(42, 2, 1, 23, 0), R(43, 2, 1, 24, 0),
        I(10, 1, 25, -1), I(11, 1, 26, 2),
    };
    const u32 expected[] = {
        0, 1, -2, 1, 0, 0x8000, 0x8001, 0xffff0001, 0x80000000,
        0x80000000, 0x7fffffff, -1, -4, 0x40000000, 0xc0000000,
        -1, 0, 3, -3, 0x8000, -1, -1, 0x7ffffffe, 1, 0, 0, 1,
    };
    RUN(program);
    for (unsigned i = 0; i < sizeof(expected) / sizeof(*expected); ++i)
        assert(SR[i] == expected[i]);
}

static void control_flow(void)
{
    const struct { u32 branch, input, taken, link; } cases[] = {
        {I(4, 1, 0, 2), 0, 1, 0}, {I(4, 1, 0, 2), 1, 0, 0},
        {I(5, 1, 0, 2), 0, 0, 0}, {I(5, 1, 0, 2), 1, 1, 0},
        {I(6, 1, 0, 2), 0, 1, 0}, {I(6, 1, 0, 2), 1, 0, 0},
        {I(7, 1, 0, 2), 0, 0, 0}, {I(7, 1, 0, 2), 1, 1, 0},
        {I(1, 1, 0, 2), -1, 1, 0}, {I(1, 1, 0, 2), 0, 0, 0},
        {I(1, 1, 1, 2), -1, 0, 0}, {I(1, 1, 1, 2), 0, 1, 0},
        {I(1, 1, 16, 2), -1, 1, 31}, {I(1, 1, 17, 2), 0, 1, 31},
        {I(2, 0, 0, 3), 0, 1, 0}, {I(3, 0, 0, 3), 0, 1, 31},
        {R(8, 1, 0, 0, 0), 12, 1, 0}, {R(9, 1, 0, 7, 0), 12, 1, 7},
    };
    for (unsigned i = 0; i < sizeof(cases) / sizeof(*cases); ++i) {
        const u32 program[] = {
            cases[i].branch, I(9, 2, 2, 1), /* delay slot */
            I(9, 2, 2, 2), I(9, 2, 2, 4),
        };
        SR[1] = cases[i].input;
        SR[2] = SR[7] = SR[31] = 0;
        RUN(program);
        assert(SR[2] == (cases[i].taken ? 5 : 7));
        assert(SR[7] == (cases[i].link == 7 ? 8 : 0));
        assert(SR[31] == (cases[i].link == 31 ? 8 : 0));
    }
}

static void memory(void)
{
    const u32 program[] = {
        I(43, 0, 1, -2), I(32, 0, 2, -2), I(36, 0, 3, -2),
        I(33, 0, 4, -2), I(37, 0, 5, -2), I(35, 0, 6, -2),
        I(40, 0, 1, -1), I(41, 0, 1, 1), I(35, 0, 7, -1),
    };
    memset(DMEM, 0xcc, 4096);
    SR[1] = 0x80ffaa55;
    RUN(program);
    assert(SR[2] == 0xffffff80 && SR[3] == 0x80);
    assert(SR[4] == 0xffff80ff && SR[5] == 0x80ff);
    assert(SR[6] == 0x80ffaa55 && SR[7] == 0x55aaaa55);
    assert(DMEM[BES(4093)] == 0xcc && DMEM[BES(3)] == 0xcc);
}

static void coprocessors(RSP_INFO info)
{
    const u32 vector[] = {
        I(18, 4, 1, 3 << 11), I(18, 0, 2, 3 << 11), /* MTC2, MFC2 */
        I(18, 6, 1, 0), I(18, 2, 3, 0), /* CTC2, CFC2: VCO */
        I(18, 6, 1, 2 << 11), I(18, 2, 4, 2 << 11), /* VCE */
        I(18, 16, 3, (3 << 11) | (5 << 6) | 0x2c), /* VXOR v5,v3,v3 */
    };
    SR[1] = 0x8003;
    memset(VR[5], 0x12, sizeof(VR[5]));
    RUN(vector);
    assert(VR[3][0] == -32765 && SR[2] == 0xffff8003);
    assert(get_VCO() == 0x8003 && SR[3] == 0xffff8003 && SR[4] == 3);
    for (unsigned i = 0; i < N; ++i)
        assert(VR[5][i] == 0);

    const u32 command[] = {MT(1, 8), MF(3, 9), MT(2, 9), MF(4, 9), MT(5, 11)};
    SR[1] = 0x127;
    SR[2] = 0x153;
    *info.DPC_CLOCK_REG = 42;
    *info.DPC_TMEM_REG = 17;
    *info.DPC_STATUS_REG = 0;
    for (unsigned busy = 0; busy < 2; ++busy) {
        if (busy) {
            info.ProcessRdpList = NULL;
            cxd4InitiateRSP(info, NULL);
            expect_cxd4_message("MTC0\nCMD_START");
            expect_cxd4_message("MTC0\nCMD_END");
        }
        *info.DPC_BUFBUSY_REG = busy;
        SR[5] = busy ? 0x255 : 0x2a;
        RUN(command);
        expect_cxd4_message(NULL);
        assert(SR[3] == 0x120 && SR[4] == 0x150 && lists == 1);
        assert(*info.DPC_STATUS_REG == (busy ? 0 : 7));
        assert(*info.DPC_CLOCK_REG == (busy ? 0 : 42));
        assert(*info.DPC_TMEM_REG == (busy ? 0 : 17));
    }
    const u32 signal[] = {MT(1, 4), MT(0, 7)};
    *info.MI_INTR_REG = 8;
    *info.SP_SEMAPHORE_REG = 1;
    SR[1] = 0x100;
    RUN(signal);
    assert(interrupts == 1 && *info.SP_SEMAPHORE_REG == 0);
}

/* Decode genuine LWC2/SWC2 instructions, including signed seven-bit offsets. */
static void transfer(unsigned store, unsigned op, unsigned reg, unsigned element,
                     unsigned base, int offset)
{
    SR[10] = base;
    const u32 program[] = {
        I(store ? 58 : 50, 10, reg, (op << 11) | (element << 7) | (offset & 127)),
    };
    RUN(program);
}

static void load_bytes(unsigned op, unsigned addr, unsigned start, unsigned count)
{
    memset(VR[8], 0xcc, sizeof(VR[8]));
    transfer(0, op, 8, 0, addr, 0);
    for (unsigned i = 0; i < 16; ++i) {
        unsigned expected = i < start || i >= start + count ? 0xcc :
                            (op == 5 ? 0 : addr) + 1 + i - start;
        assert(VR_B(8, i) == expected);
    }
}

static void store_bytes(unsigned op, unsigned addr, unsigned element,
                        unsigned first, unsigned count)
{
    for (unsigned i = 0; i < 16; ++i)
        VR_B(8, i) = i + 1;
    memset(DMEM + 64, 0xcc, 32);
    transfer(1, op, 8, element, 64 + addr, 0);
    for (unsigned i = 0; i < 32; ++i) {
        unsigned expected = i < first || i >= first + count ? 0xcc :
                            1 + ((i - first + element + (op == 5 ? 16 - count : 0)) % 16);
        assert(DMEM[BES(64 + i)] == expected);
    }
}

static void byte_transfers(void)
{
    for (unsigned i = 0; i < 32; ++i)
        DMEM[BES(i)] = i + 1;
    for (unsigned op = 0; op <= 2; ++op) {
        load_bytes(op, 0, 0, 1u << op);
        store_bytes(op, 0, 0, 0, 1u << op);
    }
    load_bytes(1, 1, 0, 2);
    load_bytes(2, 1, 0, 4); /* LLV across a word boundary */
    for (unsigned i = 0; i < 8; ++i) {
        load_bytes(3, i, 0, 8);
        store_bytes(3, i, 0, i, 8);
    }
    for (unsigned i = 0; i < 16; i += 2) {
        load_bytes(4, i, 0, 16 - i);
        load_bytes(5, i, 16 - i, i);
        if (i < 8)
            store_bytes(4, i, 0, i, 16 - i);
        store_bytes(5, i, 0, 0, i);
    }
    store_bytes(3, 0, 1, 0, 8);
    store_bytes(3, 4, 14, 4, 8);
    store_bytes(4, 6, 13, 6, 10);
    transfer(0, 0, 8, 3, 1, -1);
    assert(VR_B(8, 3) == 1);
    transfer(1, 0, 8, 3, 33, -1);
    assert(DMEM[BES(32)] == 1);
}

static void packed_transfers(void)
{
    for (unsigned i = 0; i < 32; ++i)
        DMEM[BES(i)] = 0x80 + i;
    for (unsigned op = 6; op <= 8; ++op) {
        unsigned step = op == 8 ? 2 : 1;
        for (unsigned addr = 0; addr < (op == 8 ? 2 : 8); ++addr) {
            transfer(0, op, 8, 0, addr, 0);
            for (unsigned i = 0; i < 8; ++i)
                assert((u16)VR[8][i] == (u16)((0x80 + addr + step*i) << (op == 6 ? 8 : 7)));
            if (op == 7 && addr != 0 && addr != 4)
                continue;
            memset(DMEM + 64, 0xcc, 32);
            transfer(1, op, 8, 0, 64 + addr, 0);
            for (unsigned i = 0; i < 32; ++i) {
                int written = i >= addr && i < addr + step*8 && (i - addr) % step == 0;
                assert(DMEM[BES(64 + i)] == (written ? 0x80 + i : 0xcc));
            }
        }
    }
    const u8 rotated[] = {0x8e, 0x8f, 0x80, 0x81, 0x82, 0x83, 0x84, 0x85};
    transfer(0, 7, 8, 2, 0, 0);
    for (unsigned i = 0; i < 8; ++i)
        assert(VR[8][i] == rotated[i] * 128);
    for (unsigned half = 0; half < 2; ++half) {
        memset(DMEM + 64, 0xcc, 16);
        transfer(1, 9, 8, 8 * half, 64, 0);
        for (unsigned i = 0; i < 16; ++i)
            assert(DMEM[BES(64 + i)] == (i % 4 ? 0xcc : rotated[4*half + i/4]));
    }
}

static void transpose(void)
{
    for (unsigned i = 0; i < 16; ++i)
        DMEM[BES(i)] = i + 1;
    for (unsigned i = 8; i < 16; ++i)
        memset(VR[i], 0, sizeof(VR[i]));
    transfer(0, 11, 8, 0, 0, 0);
    for (unsigned row = 0; row < 8; ++row)
        for (unsigned col = 0; col < 8; ++col)
            assert(VR[8 + row][col] == (row == col ? 0x102 + 0x202 * row : 0));
    memset(DMEM + 64, 0xcc, 16);
    transfer(1, 11, 8, 0, 64, 0);
    for (unsigned i = 0; i < 16; ++i)
        assert(DMEM[BES(64 + i)] == i + 1);
}

static void rejected_transfers(void)
{
    const struct {
        unsigned store, op, reg, element, addr;
        const char *diagnostic;
    } cases[] = {
        {0, 1, 8, 1, 0, "LSV\nIllegal element."}, {0, 1, 8, 0, 3, "LSV\nWeird addr."},
        {0, 2, 8, 1, 0, "LLV\nOdd element."}, {0, 3, 8, 1, 0, "LDV\nOdd element."},
        {1, 2, 8, 1, 0, "SLV\nIllegal element."}, {1, 2, 8, 14, 0, "SLV\nIllegal element."},
        {1, 2, 8, 0, 1, "SLV\nOdd addr."},
        {0, 4, 8, 1, 0, "LQV\nOdd element."}, {0, 4, 8, 0, 1, "LQV\nOdd addr."},
        {1, 4, 8, 0, 1, "SQV\nWeird addr."},
        {0, 5, 8, 2, 0, "LRV\nIllegal element."}, {0, 5, 8, 0, 1, "LRV\nOdd addr."},
        {1, 5, 8, 2, 0, "SRV\nIllegal element."}, {1, 5, 8, 0, 1, "SRV\nOdd addr."},
        {0, 6, 8, 2, 0, "LPV\nIllegal element."}, {1, 6, 8, 2, 0, "SPV\nIllegal element."},
        {1, 7, 8, 2, 0, "SUV\nIllegal element."}, {1, 7, 8, 0, 1, "SUV\nWeird addr."},
        {0, 8, 8, 2, 0, "LHV\nIllegal element."}, {0, 8, 8, 0, 2, "LHV\nIllegal addr."},
        {1, 8, 8, 2, 0, "SHV\nIllegal element."}, {1, 8, 8, 0, 2, "SHV\nIllegal addr."},
        {1, 9, 8, 2, 0, "SFV\nIllegal element."},
        {0, 11, 8, 1, 0, "LTV\nIllegal element."}, {0, 11, 9, 0, 0, "LTV\nUncertain case!"},
        {0, 11, 8, 0, 2, "LTV\nIllegal addr."},
        {1, 11, 8, 1, 0, "STV\nIllegal element."}, {1, 11, 9, 0, 0, "STV\nUncertain case!"},
        {1, 11, 8, 0, 2, "STV\nIllegal addr."},
        {0, 9, 8, 0, 0, "?WC2    $v08[0x0], 0x000($10)"},
        {1, 10, 8, 0, 0, "?WC2    $v08[0x0], 0x000($10)"},
    };
    u8 initial[32];
    memcpy(initial, DMEM, sizeof(initial));
    for (unsigned i = 0; i < sizeof(cases) / sizeof(*cases); ++i) {
        expect_cxd4_message(cases[i].diagnostic);
        transfer(cases[i].store, cases[i].op, cases[i].reg, cases[i].element, cases[i].addr, 0);
        expect_cxd4_message(NULL);
        assert(memcmp(DMEM, initial, sizeof(initial)) == 0);
    }
}

static void vector_memory(RSP_INFO info)
{
    static i16 scratch[2048];
    info.DMEM = (u8 *)scratch;
    cxd4InitiateRSP(info, NULL);
    byte_transfers();
    packed_transfers();
    transpose();
    rejected_transfers();
}

static void broadcasts(void)
{
    const i16 expected[][8] = {
        {1,2,3,4,5,6,7,8}, {1,2,3,4,5,6,7,8},
        {1,1,3,3,5,5,7,7}, {2,2,4,4,6,6,8,8},
        {1,1,1,1,5,5,5,5}, {2,2,2,2,6,6,6,6},
        {3,3,3,3,7,7,7,7}, {4,4,4,4,8,8,8,8},
    };
    memcpy(VR[2], expected[0], sizeof(expected[0]));
    memset(VR[1], 0, sizeof(VR[1]));
    for (unsigned e = 0; e < 16; ++e) {
        const u32 program[] = {I(18, 16 + e, 2, (1 << 11) | (3 << 6) | 0x2a)}; /* VOR */
        RUN(program);
        for (unsigned i = 0; i < 8; ++i)
            assert(VR[3][i] == (e < 8 ? expected[e][i] : e - 7));
    }
}

static void reserved_instructions(void)
{
    /* A reserved REGIMM must not reuse the previous task's jump target. */
    const u32 jump[] = {I(2, 0, 0, 3), I(9, 0, 1, 1), I(9, 0, 1, 99)};
    RUN(jump);
    assert(SR[1] == 1);
    const u32 reserved[] = {I(1, 0, 2, 0), I(9, 1, 1, 1), I(9, 1, 1, 40)};
    expect_cxd4_message("RESERVED.");
    RUN(reserved);
    expect_cxd4_message(NULL);
    assert(SR[1] == 42);

    const u32 invalid[] = {0xffffffff, 0x3f, I(16, 1, 0, 0), I(18, 1, 0, 0)};
    for (unsigned i = 0; i < sizeof(invalid) / sizeof(*invalid); ++i) {
        const u32 program[] = {invalid[i], I(9, 0, 1, 42)};
        expect_cxd4_message("RESERVED.");
        RUN(program);
        expect_cxd4_message(NULL);
        assert(SR[1] == 42);
    }
    const u32 program[] = {MT(1, 12), MT(11, 5), MF(3, 12), MF(4, 5)};
    *CR[5] = 0;
    SR[11] = 1;
    expect_cxd4_message("MTC0\nCMD_CLOCK");
    expect_cxd4_message("Invalid MTC0 from SR[11].");
    RUN(program);
    expect_cxd4_message(NULL);
    assert(SR[3] == 42 && SR[4] == 0);
    const u32 unsupported[] = {MT(1, 4), MT(2, 11)};
    SR[1] = 0x40;
    SR[2] = 0x8000;
    expect_cxd4_message("MTC0\nSP_STATUS");
    expect_cxd4_message("MTC0\nCMD_STATUS");
    RUN(unsupported);
    expect_cxd4_message(NULL);
    assert(*CR[4] == 3 && *CR[11] == 0);
}

static void semaphore(void)
{
    *CR[4] = *CR[7] = 0;
    CFG_MEND_SEMAPHORE_LOCK = 0;
    SP_CP0_MF(2, 7);
    assert(SR[2] == 0 && *CR[7] == 0 && *CR[4] == 0);
    CFG_MEND_SEMAPHORE_LOCK = 1;
    CFG_HLE_GFX = 1;
    SP_CP0_MF(2, 7);
    assert(SR[2] == 0 && *CR[7] == 0 && *CR[4] == 0);
    CFG_HLE_GFX = CFG_HLE_AUD = 0;
    SP_CP0_MF(2, 7);
    assert(SR[2] == 0 && *CR[7] == 1 && *CR[4] == SP_STATUS_HALT);
    SP_CP0_MF(2, 7);
    assert(SR[2] == 1);
    CFG_MEND_SEMAPHORE_LOCK = 0;
}

static void dma(RSP_INFO info)
{
    enum { ram_words = 8 * 1024 * 1024 / sizeof(i64) };
    static i64 cache[1024], ram[ram_words + 1];
    info.DMEM = (u8 *)cache;
    info.RDRAM = (u8 *)ram;
    cxd4InitiateRSP(info, NULL);
    const u32 program[] = {MT(1, 0), MT(2, 1), MT(3, 2), MT(4, 1), MT(3, 3)};
    SR[1] = 11;
    SR[2] = 7;
    SR[3] = 0x801008; /* Two rows of 16 bytes with an 8-byte RDRAM gap. */
    SR[4] = 65;
    ram[0] = -1; ram[1] = 42; ram[2] = 99; ram[3] = 43; ram[4] = 123;
    ram[10] = 73;
    RUN(program);
    assert(cache[0] == 0 && cache[1] == -1 && cache[2] == 42);
    assert(cache[3] == 43 && cache[4] == 123 && cache[5] == 0);
    assert(ram[8] == -1 && ram[9] == 42 && ram[10] == 73);
    assert(ram[11] == 43 && ram[12] == 123 && ram[13] == 0);
    assert(*info.SP_MEM_ADDR_REG == 8 && *info.SP_DRAM_ADDR_REG == 64);
    assert(*info.SP_RD_LEN_REG == 0x80100f && *info.SP_WR_LEN_REG == 0x80100f);
    assert(!*info.SP_DMA_BUSY_REG);

    SR[1] = 0xff8;
    SR[3] = 15;
    expect_cxd4_message("DMA over the DMEM-to-IMEM gap.");
    expect_cxd4_message("DMA over the DMEM-to-IMEM gap.");
    RUN(program);
    expect_cxd4_message(NULL);
    assert(cache[511] == -1 && cache[512] == 42 && cache[513] == 0);

    /* The second doubleword is outside RDRAM. Reads yield zero; writes
     * leave the adjacent guard untouched. The first word still transfers. */
    const u32 read_edge[] = {MT(1, 0), MT(2, 1), MT(3, 2)};
    const u32 write_edge[] = {MT(3, 3)};
    SR[1] = 0;
    SR[2] = 0x7ffff8;
    ram[ram_words - 1] = 123;
    ram[ram_words] = 456;
    cache[1] = 111;
    RUN(read_edge);
    assert(cache[0] == 123 && cache[1] == 0);
    cache[0] = 789;
    cache[1] = 999;
    RUN(write_edge);
    assert(ram[ram_words - 1] == 789 && ram[ram_words] == 456);
    assert(!*info.SP_DMA_BUSY_REG && !(*info.SP_STATUS_REG & SP_STATUS_DMA_BUSY));

    /* A burst across the 24-bit bus boundary resumes at address zero. */
    SR[2] = 0xfffff8;
    RUN(read_edge);
    assert(cache[0] == 0 && cache[1] == -1);
    cache[1] = 99;
    RUN(write_edge);
    assert(ram[0] == 99 && ram[1] == 42);
}

void test_cxd4_scalar(RSP_INFO info)
{
    info.ProcessRdpList = process_list;
    info.CheckInterrupts = check_interrupt;
    cxd4InitiateRSP(info, NULL);
    arithmetic();
    control_flow();
    memory();
    coprocessors(info);
    broadcasts();
    reserved_instructions();
    semaphore();
    vector_memory(info);
    dma(info);
}
