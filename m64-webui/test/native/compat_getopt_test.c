#include <assert.h>
#include <string.h>
#include <compat/getopt.h>

static int verbose;
static const struct option options[] = {
    {"config", required_argument, NULL, 'c'},
    {"verbose", no_argument, &verbose, 1},
    {NULL, 0, NULL, 0}
};

static void reset(void)
{
    optind = 0;
    optarg = NULL;
    verbose = 0;
}

static int next(int argc, char **argv)
{
    return getopt_long(argc, argv, "qc:", options, NULL);
}

static void test_end_of_options(void)
{
    char *empty[] = {"app", NULL};
    char *files[] = {"app", "one", "two", NULL};
    reset();
    assert(next(1, empty) == -1 && optind == 1);
    reset();
    assert(next(3, files) == -1 && optind == 1);
    assert(!strcmp(files[1], "one") && !strcmp(files[2], "two"));
}

static void test_short_arguments(void)
{
    char *args[] = {"app", "-cfirst", "-c", "-q", "-c", "", NULL};
    reset();
    assert(next(6, args) == 'c' && optind == 2);
    assert(!strcmp(optarg, "first"));
    assert(next(6, args) == 'c' && optind == 4);
    assert(!strcmp(optarg, "-q"));
    assert(next(6, args) == 'c' && optind == 6);
    assert(!strcmp(optarg, ""));
    assert(next(6, args) == -1);
}

static void test_option_clusters(void)
{
    char flags[] = "-hqcpath";
    char *args[] = {"app", flags, "game", NULL};
    reset();
    assert(getopt_long(3, args, "hqc:", options, NULL) == 'h' && optind == 1);
    assert(getopt_long(3, args, "hqc:", options, NULL) == 'q' && optind == 1);
    assert(getopt_long(3, args, "hqc:", options, NULL) == 'c' && optind == 2);
    assert(!strcmp(optarg, "path"));
    assert(getopt_long(3, args, "hqc:", options, NULL) == -1);
    assert(!strcmp(args[optind], "game"));
}

static void test_option_order(void)
{
    char *short_first[] = {"app", "-q", "one", "two", "-cfirst", "--config", "path", NULL};
    char *long_first[] = {"app", "file", "--verbose", "-cvalue", NULL};
    reset();
    assert(next(7, short_first) == 'q' && optind == 2 && !optarg);
    assert(next(7, short_first) == 'c' && optind == 3);
    assert(!strcmp(optarg, "first"));
    assert(next(7, short_first) == 'c' && optind == 5);
    assert(!strcmp(optarg, "path"));
    assert(next(7, short_first) == -1 && optind == 5);
    assert(!strcmp(short_first[5], "one") && !strcmp(short_first[6], "two"));

    reset();
    assert(next(4, long_first) == 0 && verbose == 1 && optind == 2);
    assert(next(4, long_first) == 'c' && optind == 3);
    assert(!strcmp(optarg, "value"));
    assert(next(4, long_first) == -1 && optind == 3);
    assert(!strcmp(long_first[3], "file"));
}

static void test_single_option_kind(void)
{
    char *short_only[] = {"app", "file", "-q", NULL};
    char *long_only[] = {"app", "file", "--config", "", NULL};
    reset();
    assert(next(3, short_only) == 'q' && optind == 2);
    assert(!strcmp(short_only[2], "file"));
    reset();
    assert(next(4, long_only) == 'c' && optind == 3);
    assert(!strcmp(optarg, "") && !strcmp(long_only[3], "file"));
}

static void test_errors(void)
{
    char *invalid[] = {"-:", "-z", "--verbosex", "-c", "--config"};
    for (size_t i = 0; i < sizeof invalid / sizeof invalid[0]; i++) {
        char *args[] = {"app", invalid[i], NULL};
        reset();
        assert(next(2, args) == '?');
        assert(!optarg && !verbose);
    }
}

int main(void)
{
    test_end_of_options();
    test_short_arguments();
    test_option_clusters();
    test_option_order();
    test_single_option_kind();
    test_errors();
    return 0;
}
