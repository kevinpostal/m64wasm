/* Force-include only when compiling the configuration unit, not its test host.
 * Keep libc declarations intact and redirect just the allocation calls. */
#include <stdlib.h>
#include <string.h>
#include "main/util.h"

/* Take the addresses here so the inline functions get real coverage maps. */
unsigned short (*const swap16)(unsigned short) = m64p_swap16;
unsigned int (*const swap32)(unsigned int) = m64p_swap32;
unsigned long long (*const swap64)(unsigned long long) = m64p_swap64;

void *config_malloc(size_t size);
char *config_strdup(const char *text);
void config_free(void *memory);

#define malloc config_malloc
#define strdup config_strdup
#define free config_free
