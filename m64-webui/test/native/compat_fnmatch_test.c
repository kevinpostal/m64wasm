#include <assert.h>
#include <compat/fnmatch.h>

int main(void)
{
    assert(rl_fnmatch("", "", 0) == 0);
    assert(rl_fnmatch("", "a", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("save", "save", 0) == 0);
    assert(rl_fnmatch("save", "Save", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("save", "sav", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("slot?", "slot3", 0) == 0);
    assert(rl_fnmatch("slot?", "slot", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("slot?", "slot32", 0) == FNM_NOMATCH);

    assert(rl_fnmatch("*", "", 0) == 0);
    assert(rl_fnmatch("save**", "save.bak", 0) == 0);
    assert(rl_fnmatch("s**ave", "save", 0) == 0);
    assert(rl_fnmatch("s**ave", "save.save", 0) == 0);
    assert(rl_fnmatch("*.sav", "slot.sav.bak", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("save*?", "save", 0) == FNM_NOMATCH);

    assert(rl_fnmatch("*.[Ss][Aa][Vv]", "slot.Sav", 0) == 0);
    assert(rl_fnmatch("slot[123].*", "slot4.sav", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("[]", "x", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("[xy", "x", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("[", "[", 0) == FNM_NOMATCH);

    assert(rl_fnmatch("\\*\\?\\[\\\\", "*?[\\", 0) == 0);
    assert(rl_fnmatch("slot\\*", "slot1", 0) == FNM_NOMATCH);
    assert(rl_fnmatch("slot\\", "slot\\", 0) == FNM_NOMATCH);
    return 0;
}
