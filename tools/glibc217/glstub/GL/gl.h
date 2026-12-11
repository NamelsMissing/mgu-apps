/* ParaLLEl N64 is built without OpenGL (software RDP only), yet libretro.c still includes
 * glsm.h for its enum. These stand-ins give that header the GL types it names; no GL call is made. */
#pragma once
#include <KHR/khrplatform.h>
typedef unsigned int GLenum; typedef unsigned char GLboolean; typedef unsigned int GLbitfield; typedef void GLvoid;
typedef khronos_int8_t GLbyte; typedef khronos_uint8_t GLubyte; typedef khronos_int16_t GLshort; typedef khronos_uint16_t GLushort;
typedef int GLint; typedef unsigned int GLuint; typedef int GLsizei; typedef khronos_float_t GLfloat; typedef khronos_float_t GLclampf;
typedef double GLdouble; typedef double GLclampd; typedef char GLchar; typedef khronos_intptr_t GLintptr; typedef khronos_ssize_t GLsizeiptr;
typedef khronos_int64_t GLint64; typedef khronos_uint64_t GLuint64; typedef struct __GLsync *GLsync;
