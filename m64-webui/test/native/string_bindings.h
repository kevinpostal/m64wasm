#include <string/stdstring.h>

/* Exercise the header definitions in the registry's instrumented translation unit. */
bool (*const empty_string)(const char *) = string_is_empty;
bool (*const same_string)(const char *, const char *) = string_is_equal;
bool (*const different_string)(const char *, const char *) = string_is_not_equal;
bool (*const same_folded)(const char *, const char *) = string_is_equal_case_insensitive;
bool (*const same_driver_name)(const char *, const char *) = string_is_equal_noncase;
void (*const append_parentheses)(char *, const char *, size_t) = string_add_between_pairs;
