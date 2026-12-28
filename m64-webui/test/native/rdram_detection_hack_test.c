#include "main/main.h"
#include "main/device.h"
#include "ri/rdram_detection_hack.h"
#include <assert.h>

struct device g_dev;

int main(void)
{
    uint32_t boot[0x400 / 4] = {0};
    g_dev.ri.rdram.dram = boot;
    g_dev.ri.rdram.dram_size = 0x400000;
    g_dev.si.pif.cic.version = CIC_X102;
    force_detected_rdram_size_hack();
    assert(boot[0x318 / 4] == 0x400000 && boot[0x3f0 / 4] == 0);
    g_dev.ri.rdram.dram_size = 0x800000;
    g_dev.si.pif.cic.version = CIC_X105;
    force_detected_rdram_size_hack();
    assert(boot[0x318 / 4] == 0x400000 && boot[0x3f0 / 4] == 0x800000);
    return 0;
}
