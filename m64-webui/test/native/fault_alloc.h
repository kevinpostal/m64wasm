/* Force-include only when compiling the config_file unit, not its test host.
 * Keep libc declarations intact and redirect just the allocation calls.
 * The test host (config_file_test.c) supplies the test_* definitions;
 * they wrap the real allocator so pointers stay compatible with real
 * free() in the other translation units linked into this binary. */
#pragma once

#include <stdlib.h>
#include <string.h>

void *test_malloc(size_t size);
void *test_calloc(size_t count, size_t size);
void *test_realloc(void *memory, size_t size);
char *test_strdup(const char *text);
void test_free(void *memory);

#define malloc test_malloc
#define calloc test_calloc
#define realloc test_realloc
#define strdup test_strdup
#define free test_free
