"""Isolated CPU fixtures. Only the production instruction stream is traced."""

from struct import pack, pack_into, unpack
from unittest import TestCase

from unicorn import Uc, UC_ARCH_ARM, UC_ARCH_X86, UC_HOOK_CODE, UC_MODE_ARM, UC_MODE_THUMB, UC_MODE_64
from unicorn import UC_PROT_EXEC, UC_PROT_READ, UC_PROT_WRITE
from unicorn import arm_const as arm, x86_const as x86


CODE = 0x10000
RETURN = 0x11000
CALLBACK = 0x12000
DATA = 0x20000
STACK = 0x30000
PAGE = 4096
check = TestCase()


def _execute(cpu, code, pc, preserved, *, thumb=False):
    check.assertLessEqual(len(code), PAGE)
    cpu.mem_map(CODE, PAGE, UC_PROT_READ | UC_PROT_EXEC)
    cpu.mem_write(CODE, code)
    values = {reg: 0x5a5a0000 + i for i, reg in enumerate(preserved)}
    for reg, value in values.items():
        cpu.reg_write(reg, value)
    trace = []
    cpu.hook_add(UC_HOOK_CODE, lambda uc, addr, size, data: trace.append(addr - CODE),
                 begin=CODE, end=CODE + len(code) - 1)
    cpu.emu_start(CODE | int(thumb), RETURN, count=256)
    check.assertEqual(cpu.reg_read(pc), RETURN, 'unit did not return within instruction bound')
    for reg, value in values.items():
        check.assertEqual(cpu.reg_read(reg), value, f'callee-saved register {reg}')
    return trace


def _audio(entry, code, n, *, thumb=False):
    if entry == 'convert_float_s16_asm':
        samples = (-2, -1, -0.75, -1.75 / 32768, 0, 0.5, 1, 2,
                   1.75 / 32768, -0.5, 0.25, 0.75, -0.125, 0.125, 32767 / 32768, -1 / 32768)
        expected = (-32768, -32768, -24576, -1, 0, 16384, 32767, 32767,
                    1, -16384, 8192, 24576, -4096, 4096, 32767, -1)
        args = (pack(f'<{n}f', *samples[:n]), n)
        output = pack(f'<{n}h', *expected[:n])
    elif entry == 'convert_s16_float_asm':
        samples = (-32768, -16384, -8192, -1, 0, 8192, 16384, 32767,
                   1, -2, 2, 4096, -4096, 24576, -24576, 32766)
        expected = (-0.5, -0.25, -0.125, -1 / 65536, 0, 0.125, 0.25, 32767 / 65536,
                    1 / 65536, -1 / 32768, 1 / 32768, 0.0625, -0.0625, 0.375, -0.375, 16383 / 32768)
        args = (pack(f'<{n}h', *samples[:n]), n, pack('<f', 0.5))
        output = pack(f'<{n}f', *expected[:n])
    elif entry == 'process_sinc_neon_asm':
        left = range(1, 17)
        right = (-1, 5, 4, 8, 0, 3, 9, 2, 6, -1, 3, 4, 7, -2, 0, 1)
        coefficients = (1, -0.5, 0, 0.25, 0, 0, 0, 0.5, -0.5, 0, 0, 0, 0, 1, 0, 0)
        args = tuple(pack(f'<{n}f', *values[:n]) for values in (left, right, coefficients))
        output = pack('<ff', 5, -0.5) if n == 8 else pack('<ff', 14.5, -5.5)
    else:
        raise ValueError(f'No audio fixture for {entry}')

    cpu = Uc(UC_ARCH_ARM, UC_MODE_THUMB if thumb else UC_MODE_ARM)
    cpu.reg_write(arm.UC_ARM_REG_C1_C0_2, 0xf << 20)  # CP10/CP11 access
    cpu.reg_write(arm.UC_ARM_REG_FPEXC, 1 << 30)
    cpu.mem_map(STACK, PAGE, UC_PROT_READ | UC_PROT_WRITE)
    sp = STACK + PAGE - 16
    cpu.reg_write(arm.UC_ARM_REG_SP, sp)
    cpu.reg_write(arm.UC_ARM_REG_LR, RETURN | int(thumb))
    caller = b'\x5a' * 16
    if entry == 'process_sinc_neon_asm':
        caller = pack('<I', n) + caller[4:]  # AAPCS fifth argument
    cpu.mem_write(sp, caller)
    cpu.mem_map(DATA, PAGE, UC_PROT_READ | UC_PROT_WRITE)
    dest = DATA + 32
    cpu.reg_write(arm.UC_ARM_REG_R0, dest)
    guard = b'\xa5' * 16
    cpu.mem_write(dest - 16, guard + b'\xcc' * len(output) + guard)
    for index, arg in enumerate(args, 1):
        if isinstance(arg, bytes):
            # A read past the last sample faults. All three arrays are 16-byte
            # aligned for the sinc driver's aligned coefficient load.
            addr = DATA + (2 * index + 1) * PAGE
            cpu.mem_map(addr - PAGE, PAGE, UC_PROT_READ)
            cpu.mem_write(addr - len(arg), arg)
            arg = addr - len(arg)
        cpu.reg_write(arm.UC_ARM_REG_R0 + index, arg)
    preserved = [*range(arm.UC_ARM_REG_R4, arm.UC_ARM_REG_R11 + 1),
                 *range(arm.UC_ARM_REG_D8, arm.UC_ARM_REG_D15 + 1)]
    trace = _execute(cpu, code, arm.UC_ARM_REG_PC, preserved, thumb=thumb)
    check.assertEqual(bool(cpu.reg_read(arm.UC_ARM_REG_CPSR) & (1 << 5)), thumb, 'return instruction set')
    check.assertEqual(cpu.reg_read(arm.UC_ARM_REG_SP), sp)
    check.assertEqual(cpu.mem_read(sp, len(caller)), caller)
    check.assertEqual(cpu.mem_read(dest - 16, len(output) + 32), guard + output + guard)
    return trace


def _dynarec(code, relocations, variant, stop):
    # Resolve COFF IMAGE_REL_AMD64_REL32 references to the four host globals.
    host = {'save_rsp': DATA, 'save_rip': DATA + 8, 'return_address': DATA + 16, 'reg': DATA + 32}
    check.assertEqual(set(relocations.values()), host.keys())
    image = bytearray(code)
    for offset, symbol in relocations.items():
        pack_into('<i', image, offset, host[symbol] - (CODE + offset + 4))

    cpu = Uc(UC_ARCH_X86, UC_MODE_64)
    cpu.mem_map(DATA, PAGE, UC_PROT_READ | UC_PROT_WRITE)
    cpu.mem_map(STACK, PAGE, UC_PROT_READ | UC_PROT_WRITE)
    sp = STACK + PAGE - 40  # caller shadow space and return address
    cpu.mem_write(sp, pack('<Q', RETURN))
    cpu.reg_write(x86.UC_X86_REG_RSP, sp)
    cpu.reg_write(x86.UC_X86_REG_RCX, CALLBACK)
    cpu.mem_map(CALLBACK, PAGE, UC_PROT_READ | UC_PROT_EXEC)
    cpu.mem_write(CALLBACK, b'\xc3')  # RET through the actual callback stack slot
    saved = [x86.UC_X86_REG_RBX, x86.UC_X86_REG_RBP, x86.UC_X86_REG_R12,
             x86.UC_X86_REG_R13, x86.UC_X86_REG_R14, x86.UC_X86_REG_R15]
    index_regs = [x86.UC_X86_REG_RDI, x86.UC_X86_REG_RSI]
    calls = []

    def callback(uc, address, size, data):
        calls.append(address)
        saved_sp, saved_ip, slot = unpack('<QQQ', uc.mem_read(DATA, 24))
        check.assertEqual(uc.reg_read(x86.UC_X86_REG_R15), host['reg'])
        check.assertEqual(slot, uc.reg_read(x86.UC_X86_REG_RSP))
        check.assertEqual(slot % 16, 8)
        check.assertLessEqual(slot + 40, saved_sp)
        check.assertLess(saved_sp, sp)
        check.assertTrue(CODE <= saved_ip < CODE + len(code))
        uc.mem_write(slot + 8, b'\xaa' * 32)
        # Generated code can reuse registers saved by the trampoline.
        for reg in saved:
            uc.reg_write(reg, 0xdeadbeef)
        if variant == 'win64-masm':
            for reg in index_regs:
                uc.reg_write(reg, 0xbaadf00d)
        if stop:
            # dyna_stop redirects the continuation to the saved jump instead
            # of falling straight through to the epilogue.
            uc.mem_write(slot, pack('<Q', saved_ip))

    cpu.hook_add(UC_HOOK_CODE, callback, begin=CALLBACK, end=CALLBACK)
    preserved = saved + index_regs + list(range(x86.UC_X86_REG_XMM6, x86.UC_X86_REG_XMM15 + 1))
    trace = _execute(cpu, bytes(image), x86.UC_X86_REG_RIP, preserved)
    check.assertEqual(calls, [CALLBACK])
    check.assertEqual(cpu.reg_read(x86.UC_X86_REG_RSP), sp + 8)
    return trace


def exercise(entry, code, relocations, variant):
    if entry == 'dyna_start':
        return [_dynarec(code, relocations, variant, stop) for stop in (False, True)]
    check.assertFalse(relocations)
    return [_audio(entry, code, n, thumb=variant.startswith('armv7-thumb-')) for n in (8, 16)]
