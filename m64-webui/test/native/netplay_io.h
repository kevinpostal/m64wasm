#include <stdio.h>
#include <stdint.h>
#include "dd/dd_controller.h"

/* Emit the original static functions, including the short-input path
 * not selected by the current fixed-size state components. */
static uint64_t xxh64(const void *, size_t, uint64_t);
uint64_t (*const fingerprint)(const void *, size_t, uint64_t) = xxh64;
uint32_t (*const drive_register)(uint32_t) = dd_reg;

/* Only the instrumented netplay translation unit redirects file operations. */
FILE *save_open(const char *path, const char *mode);
size_t save_write(const void *data, size_t size, size_t count, FILE *file);
int save_close(FILE *file);
#define fopen save_open
#define fwrite save_write
#define fclose save_close
