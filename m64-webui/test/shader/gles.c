#include <EGL/egl.h>
#include <GLES3/gl3.h>
#include "fixture.h"

static void attach(GLuint program, GLenum stage, const char *path)
{
    GLuint shader = glCreateShader(stage);
    const char *src = load(path, NULL);
    glShaderSource(shader, 1, &src, NULL);
    free((void *)src);
    glCompileShader(shader);
    GLint ok;
    glGetShaderiv(shader, GL_COMPILE_STATUS, &ok);
    if (!ok) {
        char log[2048];
        glGetShaderInfoLog(shader, sizeof(log), NULL, log);
        fprintf(stderr, "%s: %s\n", path, log);
        exit(1);
    }
    glAttachShader(program, shader);
    glDeleteShader(shader);
}

int main(int argc, char **argv)
{
    CHECK(argc == 4);
    int probed = !strcmp(argv[1], "probed");
    EGLDisplay dpy = eglGetDisplay(EGL_DEFAULT_DISPLAY);
    CHECK(eglInitialize(dpy, NULL, NULL));
    EGLint opts[] = {EGL_RENDERABLE_TYPE, EGL_OPENGL_ES3_BIT, EGL_SURFACE_TYPE, EGL_PBUFFER_BIT, EGL_NONE};
    EGLConfig config;
    EGLint n;
    CHECK(eglChooseConfig(dpy, opts, &config, 1, &n) && n == 1);
    EGLint version[] = {EGL_CONTEXT_CLIENT_VERSION, 3, EGL_NONE};
    EGLContext ctx = eglCreateContext(dpy, config, EGL_NO_CONTEXT, version);
    CHECK(ctx != EGL_NO_CONTEXT && eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, ctx));
    CHECK(strstr((const char *)glGetString(GL_RENDERER), "llvmpipe"));

    GLuint program = glCreateProgram();
    attach(program, GL_VERTEX_SHADER, argv[2]);
    attach(program, GL_FRAGMENT_SHADER, argv[3]);
    const char *varyings[] = {"gl_Position", "v_TexCoord", "m64Probe"};
    glTransformFeedbackVaryings(program, 2 + probed, varyings, GL_SEPARATE_ATTRIBS);
    glLinkProgram(program);
    GLint linked;
    glGetProgramiv(program, GL_LINK_STATUS, &linked);
    if (!linked) {
        char log[2048];
        glGetProgramInfoLog(program, sizeof(log), NULL, log);
        fprintf(stderr, "%s\n", log);
        return 1;
    }
    glUseProgram(program);

    // A single oversized triangle: no shared edge or overdraw, four distinct samples.
    const GLfloat vertices[][6] = {
        {-1, -1, 0, 1, 0, 0}, {3, -1, 0, 1, 2, 0}, {-1, 3, 0, 1, 0, 2}
    };
    GLuint vbo, feedback[3];
    glGenBuffers(1, &vbo);
    glBindBuffer(GL_ARRAY_BUFFER, vbo);
    glBufferData(GL_ARRAY_BUFFER, sizeof(vertices), vertices, GL_STATIC_DRAW);
    glVertexAttribPointer(0, 4, GL_FLOAT, GL_FALSE, sizeof(vertices[0]), NULL);
    glVertexAttribPointer(1, 2, GL_FLOAT, GL_FALSE, sizeof(vertices[0]), (void *)(4 * sizeof(GLfloat)));
    glEnableVertexAttribArray(0);
    glEnableVertexAttribArray(1);
    GLsizeiptr sizes[] = {12 * sizeof(float), 6 * sizeof(float), 3 * sizeof(GLuint)};
    glGenBuffers(2 + probed, feedback);
    for (int i = 0; i < 2 + probed; i++) {
        glBindBufferBase(GL_TRANSFORM_FEEDBACK_BUFFER, i, feedback[i]);
        glBufferData(GL_TRANSFORM_FEEDBACK_BUFFER, sizes[i], NULL, GL_STREAM_READ);
    }

    GLuint fbo, attachments[2], texture;
    glGenFramebuffers(1, &fbo);
    glBindFramebuffer(GL_FRAMEBUFFER, fbo);
    glGenRenderbuffers(1 + probed, attachments);
    const GLenum outputs[] = {GL_COLOR_ATTACHMENT0, GL_COLOR_ATTACHMENT1};
    for (int i = 0; i < 1 + probed; i++) {
        glBindRenderbuffer(GL_RENDERBUFFER, attachments[i]);
        glRenderbufferStorage(GL_RENDERBUFFER, i ? GL_R32UI : GL_RGBA8, 2, 2);
        glFramebufferRenderbuffer(GL_FRAMEBUFFER, outputs[i], GL_RENDERBUFFER, attachments[i]);
    }
    glDrawBuffers(1 + probed, outputs);
    CHECK(glCheckFramebufferStatus(GL_FRAMEBUFFER) == GL_FRAMEBUFFER_COMPLETE);
    glViewport(0, 0, 2, 2);
    glDisable(GL_DITHER);
    const GLubyte rgba[] = {255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 64, 12, 34, 56, 78};
    glGenTextures(1, &texture);
    glBindTexture(GL_TEXTURE_2D, texture);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA8, 2, 2, 0, GL_RGBA, GL_UNSIGNED_BYTE, rgba);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_NEAREST);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_NEAREST);
    glUniform1i(glGetUniformLocation(program, "u_Texture"), 0);
    glBeginTransformFeedback(GL_TRIANGLES);
    glDrawArrays(GL_TRIANGLES, 0, 3);
    glEndTransformFeedback();

    GLubyte pixels[16];
    glReadPixels(0, 0, 2, 2, GL_RGBA, GL_UNSIGNED_BYTE, pixels);
    emit(pixels, sizeof(pixels));
    for (int i = 0; i < 2 + probed; i++) {
        glBindBuffer(GL_TRANSFORM_FEEDBACK_BUFFER, feedback[i]);
        void *data = glMapBufferRange(GL_TRANSFORM_FEEDBACK_BUFFER, 0, sizes[i], GL_MAP_READ_BIT);
        CHECK(data);
        emit(data, sizes[i]);
        CHECK(glUnmapBuffer(GL_TRANSFORM_FEEDBACK_BUFFER));
    }
    if (probed) {
        GLuint probes[4];
        glReadBuffer(GL_COLOR_ATTACHMENT1);
        glReadPixels(0, 0, 2, 2, GL_RED_INTEGER, GL_UNSIGNED_INT, probes);
        emit(probes, sizeof(probes));
    }
    CHECK(glGetError() == GL_NO_ERROR && fflush(stdout) == 0);
    CHECK(eglMakeCurrent(dpy, EGL_NO_SURFACE, EGL_NO_SURFACE, EGL_NO_CONTEXT));
    CHECK(eglDestroyContext(dpy, ctx) && eglTerminate(dpy));
}
