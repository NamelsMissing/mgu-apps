/* Program entry for executables built against newer glibc: binds __libc_start_main to its
 * glibc 2.2.5 version (crt1.o of glibc >= 2.34 needs 2.34). No init/fini: the 2.2.5 entry
 * runs ELF constructors itself where needed, and these programs have none. */
    .symver __libc_start_main,__libc_start_main@GLIBC_2.2.5
    .text
    .globl _start
    .type _start,@function
_start:
    xor %ebp, %ebp
    mov %rdx, %r9
    pop %rsi
    mov %rsp, %rdx
    and $-16, %rsp
    push %rax
    push %rsp
    xor %r8d, %r8d
    xor %ecx, %ecx
    mov main@GOTPCREL(%rip), %rdi
    call *__libc_start_main@GOTPCREL(%rip)
    hlt
    .size _start, .-_start
    .section .note.GNU-stack,"",@progbits
