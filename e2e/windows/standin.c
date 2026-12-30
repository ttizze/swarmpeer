#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>
#include <shellapi.h>
/* Writes down what it is given, as UTF-8. */
int main(void) {
    int n; wchar_t **w = CommandLineToArgvW(GetCommandLineW(), &n);
    if (n > 2 && !wcscmp(w[1], L"thread") && !wcscmp(w[2], L"show")) { puts("{\"thread\":{\"pendingRequestCount\":0}}"); return 0; }
    FILE *f = fopen(getenv("GOT"), "ab");
    for (int i = 1; i < n; i++) { char b[200000]; WideCharToMultiByte(CP_UTF8, 0, w[i], -1, b, sizeof b, 0, 0); fprintf(f, "%s\n", b); }
    int c; while ((c = getchar()) != EOF) fputc(c, f);
    fprintf(f, "=====\n"); fclose(f); return 0;
}
