#define LIBRETRO
#include "vu/vu.h"
#include "module.h"
#include "su.h"
#include "main/rom.h"

#include <assert.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* rsp.h declares the unprefixed plugin interface. */
void CALL cxd4GetDllInfo(PLUGIN_INFO *);
m64p_error CALL cxd4PluginGetVersion(m64p_plugin_type *, int *, int *, const char **, int *);
void CALL cxd4InitiateRSP(RSP_INFO, pu32);
u32 CALL cxd4DoRspCycles(u32);
void CALL cxd4RomClosed(void);
void expect_cxd4_message(const char *message);
void test_cxd4_scalar(RSP_INFO info);

static u32 dmem[1024], imem[1024], dram[1024];
static u32 sp_regs[8], dp_regs[8], pc, mi;
static char events[4];
static unsigned event_count;

static void record(char event)
{
    assert(event_count < sizeof(events));
    events[event_count++] = event;
}

static void interrupt(void)
{
    assert(mi & 1);
    record('I');
}

static void display_list(void) { record('G'); }
static void audio_list(void) { record('A'); }
static void show_frame(void) { record('F'); }

static const RSP_INFO info = {
    .RDRAM = (u8 *)dram, .DMEM = (u8 *)dmem, .IMEM = (u8 *)imem,
    .MI_INTR_REG = &mi, .SP_PC_REG = &pc,
    .SP_MEM_ADDR_REG = &sp_regs[0], .SP_DRAM_ADDR_REG = &sp_regs[1],
    .SP_RD_LEN_REG = &sp_regs[2], .SP_WR_LEN_REG = &sp_regs[3],
    .SP_STATUS_REG = &sp_regs[4], .SP_DMA_FULL_REG = &sp_regs[5],
    .SP_DMA_BUSY_REG = &sp_regs[6], .SP_SEMAPHORE_REG = &sp_regs[7],
    .DPC_START_REG = &dp_regs[0], .DPC_END_REG = &dp_regs[1],
    .DPC_CURRENT_REG = &dp_regs[2], .DPC_STATUS_REG = &dp_regs[3],
    .DPC_CLOCK_REG = &dp_regs[4], .DPC_BUFBUSY_REG = &dp_regs[5],
    .DPC_PIPEBUSY_REG = &dp_regs[6], .DPC_TMEM_REG = &dp_regs[7],
    .CheckInterrupts = interrupt, .ProcessDlistList = display_list,
    .ProcessAlistList = audio_list, .ShowCFB = show_frame,
};

static void plugin_info(void)
{
    PLUGIN_INFO legacy = {0};
    cxd4GetDllInfo(&legacy);
    assert(legacy.Version == 0x0102 && legacy.Type == PLUGIN_TYPE_RSP);
    assert(strcmp(legacy.Name, "Static Interpreter") == 0);
    assert(!legacy.NormalMemory && legacy.MemoryBswaped == USE_CLIENT_ENDIAN);

    m64p_plugin_type type = M64PLUGIN_NULL;
    int version = -1, api = -1, capabilities = -1;
    const char *name = NULL;
    assert(cxd4PluginGetVersion(&type, &version, &api, &name, &capabilities) == M64ERR_SUCCESS);
    assert(type == M64PLUGIN_RSP && version == 0x0101 && api == 0x020000);
    assert(name && strcmp(name, legacy.Name) == 0 && capabilities == 0);
    assert(cxd4PluginGetVersion(NULL, NULL, NULL, NULL, NULL) == M64ERR_SUCCESS);

    RSP_INFO probe = info;
    probe.IMEM = probe.DMEM;
    pc = 0x40;
    u32 cycles = 99;
    cxd4InitiateRSP(probe, &cycles);
    assert(cycles == 0 && pc == 0x40);
}

static void execute(u32 cycles, const char *expected_events)
{
    event_count = 0;
    assert(cxd4DoRspCycles(71) == cycles);
    assert(event_count == strlen(expected_events));
    assert(memcmp(events, expected_events, event_count) == 0);
    expect_cxd4_message(NULL);
}

static void task(u32 type, u32 status)
{
    dmem[0xfc0 / 4] = type;
    imem[0] = 0x0000000d; /* BREAK, also bounds any unexpected fallback. */
    pc = 0;
    mi = 0x08;
    sp_regs[4] = status;
    dp_regs[3] = 0x03; /* XBUS and FREEZE */
}

static void interpreted(u32 type, const char *message, const char *callbacks)
{
    task(type, SP_STATUS_INTR_BREAK);
    if (message)
        expect_cxd4_message(message);
    execute(71, callbacks);
    assert(pc == 0x04001004 && mi == 0x09);
    assert(sp_regs[4] == (SP_STATUS_INTR_BREAK | SP_STATUS_BROKE | SP_STATUS_HALT));
    assert(dp_regs[3] == 0x03);
}

static void task_dispatch(void)
{
    static const char titles[][sizeof(ROM_HEADER.Name)] = {
        "WORLD DRIVER CHAMP", "Indiana Jones", "Rogue Squadron", "rogue squadron",
        "Battle for Naboo", "Stunt Racer 64", "GAUNTLET LEGENDS",
    };
    dmem[0xff0 / 4] = 0x100;
    for (size_t i = 0; i < sizeof(titles) / sizeof(titles[0]); ++i) {
        memcpy(ROM_HEADER.Name, titles[i], sizeof(ROM_HEADER.Name));
        CFG_HLE_GFX = 1;
        cxd4InitiateRSP(info, NULL);
        assert(pc == 0);
        interpreted(M_GFXTASK, NULL, "I");
        cxd4RomClosed();
        assert(pc == 0x04001000);
    }
    memset(ROM_HEADER.Name, 0, sizeof(ROM_HEADER.Name));
    u32 cycles = 1;
    cxd4InitiateRSP(info, &cycles);
    assert(cycles == 0 && pc == 0);
    interpreted(M_AUDTASK, NULL, "I");
    interpreted(M_VIDTASK, "M_VIDTASK", "I");
    interpreted(M_NJPEGTASK, NULL, "I");
    interpreted(M_NULTASK, "M_NULTASK", "I");
    interpreted(M_HVQTASK, "M_HVQTASK", "I");
    interpreted(M_HVQMTASK, NULL, "FI");
    interpreted(0, NULL, "I"); /* No OS task descriptor. */

    task(M_HVQMTASK, SP_STATUS_HALT);
    expect_cxd4_message("SP_STATUS_HALT");
    execute(0, "");
    assert(pc == 0 && mi == 0x08 && sp_regs[4] == SP_STATUS_HALT);

    CFG_HLE_GFX = 1;
    dmem[0xff0 / 4] = 0;
    interpreted(M_GFXTASK, NULL, "I"); /* Null display list. */
    dmem[0xff0 / 4] = 0x100;
    task(M_GFXTASK, SP_STATUS_INTR_BREAK);
    execute(0, "GI");
    assert(pc == 0 && mi == 0x09 && dp_regs[3] == 0x01);
    assert(sp_regs[4] == 0x243); /* SIG2, INTR_BREAK, BROKE, HALT */
    CFG_HLE_AUD = 1;
    task(M_AUDTASK, SP_STATUS_INTR_BREAK);
    execute(0, "AI");
    assert(pc == 0 && mi == 0x09 && dp_regs[3] == 0x03 && sp_regs[4] == 0x243);

    RSP_INFO optional = info;
    optional.ShowCFB = NULL;
    optional.ProcessDlistList = optional.ProcessAlistList = NULL;
    cxd4InitiateRSP(optional, NULL);
    interpreted(M_HVQMTASK, NULL, "I");
    CFG_HLE_GFX = CFG_HLE_AUD = 1;
    task(M_GFXTASK, 0);
    execute(0, "");
    assert(pc == 0 && mi == 0x08 && dp_regs[3] == 0x01 && sp_regs[4] == 0x203);
    task(M_AUDTASK, 0);
    execute(0, "");
    assert(pc == 0 && mi == 0x08 && dp_regs[3] == 0x03 && sp_regs[4] == 0x203);
}

static void status_write(u32 command, const char *callbacks)
{
    task(M_NJPEGTASK, 0);
    imem[0] = 0x34010000 | command; /* ORI $1, $0, command */
    imem[1] = 0x40812000;           /* MTC0 $1, SP_STATUS */
    imem[2] = 0x0000000d;
    execute(71, callbacks);
    assert(pc == 0x04001008 && sp_regs[4] == SP_STATUS_SIG0);
}

static void status_poll(void)
{
    task(M_NJPEGTASK, SP_STATUS_SIG1);
    for (unsigned i = 0; i < 16; ++i)
        imem[i] = 0x40022000; /* MFC0 $2, SP_STATUS */
    imem[16] = 0x0000000d;
    execute(71, "");
    assert(SR[2] == SP_STATUS_SIG1 && mi == 0x08);
}

static void task_resume(void)
{
    cxd4InitiateRSP(info, NULL);
    status_write(0x410, "I"); /* SET_SIG0 | SET_INTR */
    assert(mi == 0x09);
    sp_regs[7] = 1; /* CPU holds the semaphore. */
    status_write(0x402, ""); /* SET_SIG0 | SET_HALT */
    assert(sp_regs[7] == 1 && mi == 0x08);
    sp_regs[7] = 0;
    status_poll();
    assert(pc == 0x04001044 && sp_regs[4] == (SP_STATUS_SIG1 | 3));

    /* A yield without an interrupt or semaphore shortens the polling limit. */
    status_write(0x402, "");
    status_poll();
    assert(pc == 0x04001040 && sp_regs[4] == SP_STATUS_SIG1);
    execute(71, ""); /* Resume at BREAK. */
    assert(pc == 0x04001044 && sp_regs[4] == (SP_STATUS_SIG1 | 3));
    cxd4RomClosed();
    cxd4InitiateRSP(info, NULL);
    status_poll();
    assert(pc == 0x04001044 && sp_regs[4] == (SP_STATUS_SIG1 | 3));
}

static void check_dump(const char *suffix, const u8 *expected)
{
    char path[32] = "rcpcache.";
    FILE *stream = my_fopen(my_strcat(path, suffix), "rb");
    assert(stream);
    u8 bytes[4097];
    assert(my_fread(bytes, 1, sizeof(bytes), stream) == 4096);
    assert(feof(stream) && memcmp(bytes, expected, 4096) == 0);
    assert(my_fclose(stream) == 0);
    assert(unlink(path) == 0);
}

static void cache_exports(void)
{
    static const u8 data[4096] = {0x12, 0x34, 0x56, 0x78, [4092] = 0x89, 0xab, 0xcd, 0xef};
    static const u8 code[4096] = {0x34, 0x01, 0x04, 0x10, [4095] = 0x0d};
    memset(dmem, 0, sizeof(dmem));
    memset(imem, 0, sizeof(imem));
    dmem[0] = 0x12345678;
    dmem[1023] = 0x89abcdef;
    imem[0] = 0x34010410;
    imem[1023] = 0x0000000d;

    /* The exporter uses fixed relative filenames. Never write in the checkout. */
    char scratch[] = "/tmp/cxd4-export.XXXXXX";
    int cwd = open(".", O_RDONLY);
    if (cwd < 0 || !mkdtemp(scratch) || chdir(scratch) != 0)
        abort();
    export_SP_memory();
    check_dump("dhex", data);
    check_dump("ihex", code);
    if (fchdir(cwd) != 0 || close(cwd) != 0 || rmdir(scratch) != 0)
        abort();
}

static void reserved_vectors(void)
{
    i16 left[N] = {1, 3, 5, 7, 9, 11, 13, 15};
    i16 right[N] = {-1, -2, -3, -4, -5, -6, -7, -8};
    const i16 zeros[N] = {0};
    memset(VACC, 0, sizeof(VACC));
    memcpy(VACC_L, right, sizeof(right));
    set_VCO(0x3141);
    set_VCC(0x5926);
    set_VCE(0x53);
    const unsigned opcodes[] = {0x12, 0x02};
    for (unsigned i = 0; i < 2; ++i) {
        memcpy(V_result, left, sizeof(left));
        if (opcodes[i] == 0x02)
            expect_cxd4_message("VMUL IQ");
        expect_cxd4_message("C2\nRESERVED");
        COP2_C2[opcodes[i]](left, right);
        expect_cxd4_message(NULL);
        assert(memcmp(V_result, zeros, sizeof(zeros)) == 0);
        assert(memcmp(VACC_L, right, sizeof(right)) == 0);
        assert(get_VCO() == 0x3141 && get_VCC() == 0x5926 && get_VCE() == 0x53);
    }
}

void test_cxd4_module(void)
{
    plugin_info();
    task_dispatch();
    task_resume();
    cache_exports();
    test_cxd4_scalar(info);
    cxd4RomClosed();
    reserved_vectors();
}
