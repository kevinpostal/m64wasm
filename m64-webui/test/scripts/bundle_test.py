"""Exercise the unmodified bundle commands inside disposable, unprivileged chroots."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


INSTALL = 'install_binary_bundle.sh'
UNINSTALL = 'uninstall_binary_bundle.sh'
PLUGINS = ['mupen64plus-' + name + '.so' for name in
           ('audio-sdl', 'input-sdl', 'rsp-hle', 'video-rice', 'video-glide64mk2')]
CORE = 'libmupen64plus.so.2.0'
DATA = ['font.ttf', 'mupen64plus.cht', 'mupen64plus.ini', 'doc/README', 'doc/LICENSE',
        'm64p_test_rom.v64', 'RiceVideoLinux.ini', 'InputAutoCfg.ini', 'Glide64mk2.ini']
MAN = 'man6/mupen64plus.6'
# Lengths expose null/unset vs supplied without having to parse quoted xtrace arguments.
PREFIX = '+@$LINENO:${FUNCNAME[0]}:${#1},${#2},${#3},${#4},${#5},${#6},${#INSTALL_STRIP_FLAG}:'


def check(ok, detail):
    if not ok:
        raise AssertionError(detail)


def binaries():
    programs = {f'/bin/{name}': Path('/usr/bin') / name for name in
                ('bash', 'sh', 'install', 'strip', 'basename', 'rm', 'rmdir')}
    # Only query the distribution's binaries, never anything from the checkout.
    deps = subprocess.check_output(['ldd', *programs.values()], text=True)
    programs['/sbin/ldconfig'] = Path('/sbin/ldconfig.real')
    programs['/bin/which'] = Path('/usr/bin/which')
    for lib in re.findall(r'(/\S+) \(0x', deps):
        programs[lib] = Path(lib)
    return programs


@contextmanager
def sandbox(programs, scripts, tool='gnu'):
    with tempfile.TemporaryDirectory(prefix='m64-bundle-') as tmp:
        jail = Path(tmp) / 'root'
        jail.mkdir(mode=0o755)
        for target, src in programs.items():
            dest = jail / target.lstrip('/')
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(src, dest)
        for script in scripts:
            shutil.copyfile(script, jail / script.name)
        # /dev/null is only used for output redirection, not as an input device.
        (jail / 'dev').mkdir()
        (jail / 'dev/null').touch()
        (jail / 'dev/null').chmod(0o666)
        for directory in ['etc', 'work', 'usr/local']:
            dest = jail / directory
            dest.mkdir(parents=True)
            os.chown(dest, 65534, 65534)
        install = jail / 'bin/install'
        if tool == 'missing':
            install.unlink()
        elif tool == 'ginstall':
            install.rename(jail / 'bin/ginstall')
        elif tool == 'bsd':
            # Model a host lacking the GNU options; still perform real installs.
            install.rename(jail / 'bin/gnu-install')
            install.write_text('#!/bin/sh\ncase "$1" in --help|-D) exit 1;; esac\n'
                               'exec /bin/gnu-install "$@"\n')
            install.chmod(0o755)
        yield jail


def run(jail, runs, script, args=(), *, status=0, strip_flag=None):
    env = {'PATH': '/bin', 'TRACE_PREFIX': PREFIX}
    if strip_flag is not None:
        env['INSTALL_STRIP_FLAG'] = strip_flag
    # No command, including the no-argument cases or /sbin/ldconfig, may run
    # outside this root. No bind mounts, inherited privileged user or fallback.
    proc = subprocess.run(['/usr/sbin/chroot', '--userspec=65534:65534', '--groups=65534', jail,
                           '/bin/sh', '-c', 'cd /work && export PS4="$TRACE_PREFIX" BASH_XTRACEFD=3 '
                           '&& exec /bin/bash --posix -x "$@" 3>trace', 'unit', '/' + script, *args],
                          env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=10)
    check(proc.returncode == status, (script, args, proc.returncode, proc.stdout, proc.stderr))
    runs[script].append({'status': proc.returncode, 'trace': (jail / 'work/trace').read_text()})
    return proc.stdout, proc.stderr


def round_trip(jail, runs, args, directories, tool):
    work = jail / 'work'
    share, binary, lib, plugins, man = (jail / name.lstrip('/') for name in directories)
    for name in DATA + [MAN, 'mupen64plus']:
        # Synthetic text only, including the filename expected by the legacy ROM step.
        dest = work / name
        dest.parent.mkdir(exist_ok=True)
        dest.write_text('test marker: ' + name)
    for name in [CORE, *PLUGINS]:
        shutil.copyfile('/bin/true', work / name)
        os.utime(work / name, (123456, 123456))
    custom = tool == 'ginstall'
    if custom:
        for directory in (share, lib):
            directory.mkdir()
            os.chown(directory, 65534, 65534)
        (share / 'keep').write_text('unrelated')
        (lib / 'libmupen64plus.so').symlink_to(CORE)
    stdout, stderr = run(jail, runs, INSTALL, args,
                         strip_flag='--preserve-timestamps' if custom else None)
    check(stdout.endswith('Installation successful.\n'), stdout)
    check(stderr == ('warning: GNU install not found, assuming BSD install\n' if tool == 'bsd' else ''), stderr)
    check((jail / 'etc/ld.so.cache').stat().st_size > 0, 'isolated ldconfig did not build its cache')
    installed = {share / name: name for name in DATA}
    installed.update({plugins / name: name for name in PLUGINS})
    installed.update({binary / 'mupen64plus': 'mupen64plus', lib / CORE: CORE, man / MAN: MAN})
    for dest, name in installed.items():
        check(dest.stat().st_mode & 0o777 == (0o755 if name == 'mupen64plus' else 0o644), dest)
        if name == CORE or name in PLUGINS:
            check(dest.read_bytes().startswith(b'\x7fELF'), dest)
            check((dest.stat().st_mtime == 123456) == custom, dest)
        else:
            check(dest.read_bytes() == (work / name).read_bytes(), dest)
    stdout, stderr = run(jail, runs, UNINSTALL, args)
    check(stdout.endswith('Done.\n') and not stderr, (stdout, stderr))
    if custom:
        check((share / 'keep').read_text() == 'unrelated', 'unrelated data removed')
    else:
        check(not share.exists(), 'empty share directory left behind')
    check(not list(lib.glob('libmupen64plus.so*')), 'core link left behind')
    for path in [*installed, share / 'doc', binary, plugins, man]:
        check(not path.exists(), path)


def units(scripts):
    if os.geteuid() != 0 or not Path('/.dockerenv').is_file():
        raise RuntimeError('bundle units require a disposable Docker container with CAP_SYS_CHROOT')
    programs = binaries()
    runs = {script.name: [] for script in scripts}
    with sandbox(programs, scripts) as jail:
        for name in (INSTALL, UNINSTALL):
            stdout, stderr = run(jail, runs, name, ['extra'] * 7, status=1)
            check(stdout.startswith(f'usage: {name} [PREFIX] [SHAREDIR] [BINDIR] [LIBDIR] [PLUGINDIR] [MANDIR]\n')
                  and not stderr, (stdout, stderr))
        check(not (jail / 'etc/ld.so.cache').exists(), 'usage changed library cache')
        run(jail, runs, 'control.sh', ['yes'])
    with sandbox(programs, scripts, 'missing') as jail:
        stdout, stderr = run(jail, runs, INSTALL, ['/work/empty'], status=1)
        check(not stdout and stderr == 'error: install tool not found\n', (stdout, stderr))
    with sandbox(programs, scripts) as jail:
        stdout, stderr = run(jail, runs, INSTALL, ['/work/incomplete'], status=1)
        check('libmupen64plus.so.2.' in stderr and 'successful' not in stdout
              and not (jail / 'etc/ld.so.cache').exists(), (stdout, stderr))
        stdout, stderr = run(jail, runs, UNINSTALL, ['/work/incomplete'], status=1)
        check('rmdir' in stderr and 'Done.' not in stdout, (stdout, stderr))
    # The default prefix is strictly the fresh jail's usr/local, never the host's.
    for tool, args in [('gnu', []), ('bsd', ['/work/custom prefix']),
                       ('ginstall', ['/work/override', '/work/shared data', '/work/exec',
                                     '/work/core', '/work/modules', '/work/manual'])]:
        prefix = args[0] if args else '/usr/local'
        directories = args[1:] or [prefix + '/' + part for part in
                                   ('share/mupen64plus', 'bin', 'lib', 'lib/mupen64plus', 'share/man')]
        with sandbox(programs, scripts, tool) as jail:
            round_trip(jail, runs, args, directories, tool)
    return runs


if __name__ == '__main__':
    json.dump(units([Path(name) for name in sys.argv[1:]]), sys.stdout)
