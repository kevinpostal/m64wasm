#include "plugin/plugin.h"
#include "main/device.h"
#include "main/main.h"
#include "main/rom.h"
#include "dd/dd_rom.h"
#include <assert.h>
#include <stdlib.h>
#include <string.h>

struct device g_dev;
ALIGN(4096, uint32_t g_rdram[RDRAM_MAX_SIZE / 4]);
unsigned char *g_rom, *g_ddrom;
int g_rom_size, g_ddrom_size;
static unsigned char cart[64], disk[64], *expected_header;
static unsigned stage, display_lists;
static enum gfx_plugin_type expected_gfx;
static enum rsp_plugin_type expected_rsp;
static int gfx_ok;

static int start_gfx(GFX_INFO info, enum gfx_plugin_type kind)
{
    assert(stage++ == 0 && expected_gfx == kind);
    assert(info.HEADER == expected_header && info.RDRAM == (unsigned char *)g_rdram);
    assert(info.DMEM == (unsigned char *)g_dev.sp.mem && info.IMEM == info.DMEM + 4096);
    *info.VI_WIDTH_REG = 320;
    *info.DPC_START_REG = 0x700;
    info.CheckInterrupts();
    assert(g_dev.vi.regs[VI_WIDTH_REG] == 320 && g_dev.dp.dpc_regs[DPC_START_REG] == 0x700);
    return gfx_ok;
}

/* Unexpected plugin calls must fail the host, not silently succeed. */
#define VERSION(prefix) \
    m64p_error prefix##PluginGetVersion(m64p_plugin_type *type, int *v, int *api, const char **name, int *caps) { abort(); }
#define VIDEO(prefix, kind) \
    VERSION(prefix) \
    int prefix##InitiateGFX(GFX_INFO info) { return start_gfx(info, kind); } \
    void prefix##ProcessDList(void) { assert(expected_gfx == kind); ++display_lists; } \
    void prefix##ChangeWindow(void) { abort(); } \
    void prefix##MoveScreen(int x, int y) { abort(); } \
    void prefix##ProcessRDPList(void) { abort(); } \
    void prefix##RomClosed(void) { abort(); } \
    int prefix##RomOpen(void) { abort(); } \
    void prefix##ShowCFB(void) { abort(); } \
    void prefix##UpdateScreen(void) { abort(); } \
    void prefix##ViStatusChanged(void) { abort(); } \
    void prefix##ViWidthChanged(void) { abort(); } \
    void prefix##ReadScreen2(void *p, int *w, int *h, int front) { abort(); } \
    void prefix##SetRenderingCallback(void (*callback)(int)) { abort(); } \
    void prefix##FBRead(unsigned addr) { abort(); } \
    void prefix##FBWrite(unsigned addr, unsigned size) { abort(); } \
    void prefix##FBGetFrameBufferInfo(void *p) { abort(); }
VIDEO(angrylion, GFX_ANGRYLION)
VIDEO(rice, GFX_RICE)
VIDEO(gln64, GFX_GLN64)
VIDEO(glide64, GFX_GLIDE64)
VIDEO(parallel, GFX_PARALLEL)

VERSION(input)
void inputControllerCommand(int channel, unsigned char *cmd) { abort(); }
void inputReadController(int channel, unsigned char *cmd) { abort(); }
int inputRomOpen(void) { abort(); }
void inputRomClosed(void) { abort(); }
void inputInitiateControllers(CONTROL_INFO info)
{
    assert(stage++ == 1 && info.Controls == Controls);
    for (int i = 0; i < 4; ++i) {
        assert(!Controls[i].Present && !Controls[i].RawData && Controls[i].Plugin == PLUGIN_NONE);
        Controls[i].Present = 1;
    }
}

static void start_rsp(RSP_INFO info, unsigned *cycles, enum rsp_plugin_type kind)
{
    assert(stage++ == 2 && expected_rsp == kind && !cycles);
    assert(info.RDRAM == gfx_info.RDRAM && info.IMEM == gfx_info.IMEM && info.DMEM == gfx_info.DMEM);
    assert(*info.DPC_START_REG == 0x700 && info.MI_INTR_REG == gfx_info.MI_INTR_REG);
    *info.SP_PC_REG = 0x100;
    assert(g_dev.sp.regs2[SP_PC_REG] == 0x100);
    assert(!info.ProcessAlistList && info.ShowCFB == gfx.showCFB);
    info.ProcessDlistList();
}
#define SIGNAL(prefix, kind) \
    VERSION(prefix) \
    void prefix##InitiateRSP(RSP_INFO info, unsigned *cycles) { start_rsp(info, cycles, kind); } \
    unsigned prefix##DoRspCycles(unsigned cycles) { assert(expected_rsp == kind); return cycles; } \
    void prefix##RomClosed(void) { abort(); }
SIGNAL(hle, RSP_HLE)
SIGNAL(cxd4, RSP_CXD4)
SIGNAL(parallelRSP, RSP_PARALLEL)

static void connect_plugins(enum gfx_plugin_type video, enum rsp_plugin_type signal, unsigned char *header)
{
    stage = display_lists = 0;
    expected_header = header;
    expected_gfx = video;
    expected_rsp = signal;
    memset(Controls, 0xff, sizeof Controls);
    plugin_connect_all(video, signal);
    assert(stage == 3 && display_lists == 1 && Controls[3].Present);
    assert(rsp.doRspCycles(87) == 87);
}

int main(void)
{
    g_rom = cart;
    g_rom_size = sizeof cart;
    gfx_ok = 1;
    connect_plugins(GFX_RICE, RSP_HLE, cart);
    g_ddrom = disk;
    connect_plugins(GFX_GLN64, RSP_CXD4, cart);
    g_ddrom_size = sizeof disk;
    connect_plugins(GFX_PARALLEL, RSP_PARALLEL, cart);
    g_rom = NULL;
    connect_plugins(GFX_GLIDE64, RSP_HLE, NULL);
    g_rom_size = 0;
    connect_plugins(GFX_ANGRYLION, RSP_CXD4, disk);
    /* The void API still starts input and RSP after a failed GFX init. */
    gfx_ok = 0;
    connect_plugins(GFX_RICE, RSP_HLE, disk);
    return 0;
}
