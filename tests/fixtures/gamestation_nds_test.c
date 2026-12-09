/* Minimal DS test program (original, public domain): ARM9 framebuffer on VRAM A,
 * a diagonal gradient that scrolls one step per frame plus a frame counter bar.
 * tests/gamestation_retro.test.js embeds its 228-byte ARM9 binary, built with:
 *   clang --target=armv5te-none-eabi -mcpu=arm946e-s -marm -O2 -ffreestanding -fno-builtin -nostdlib -c
 *   ld.lld -T (". = 0x02000000; .text : { *(.text.start) *(.text*) }") ; llvm-objcopy -O binary */
#define R32(a) (*(volatile unsigned int *)(a))
#define R16(a) (*(volatile unsigned short *)(a))
#define R8(a)  (*(volatile unsigned char *)(a))
void main9(void)
{
    R32(0x04000304) = 0x8003;          /* POWCNT1: LCDs, 2D engine A, A on top */
    R8(0x04000240) = 0x80;             /* VRAMCNT_A: enabled, LCDC */
    R32(0x04000000) = 0x00020000;      /* DISPCNT A: VRAM display, bank A */
    volatile unsigned short *fb = (volatile unsigned short *)0x06800000;
    unsigned frame = 0;
    for (;;) {
        while (R16(0x04000006) != 192) {}
        for (unsigned y = 0; y < 192; y++)
            for (unsigned x = 0; x < 256; x++) {
                unsigned v = (x + y + frame) & 31;
                fb[y * 256 + x] = (unsigned short)(v | ((31 - v) << 5) | (((x >> 3) & 31) << 10));
            }
        for (unsigned x = 0; x < (frame & 255); x++) fb[x] = 0x7fff;   /* white bar = frame count */
        frame++;
        while (R16(0x04000006) == 192) {}
    }
}
__attribute__((naked, section(".text.start"))) void _start(void)
{
    __asm__ volatile("ldr sp, =0x023F0000\n\tbl main9\n1:\tb 1b\n\t.ltorg");
}
