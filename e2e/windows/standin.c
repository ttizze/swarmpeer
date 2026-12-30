#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>
#include <shellapi.h>
/* Writes down what it is given, as UTF-8. */
int main(void) {
    int n; wchar_t **w = CommandLineToArgvW(GetCommandLineW(), &n);
    if (n > 2 && !wcscmp(w[1], L"thread") && !wcscmp(w[2], L"show")) { puts("{\"thread\":{\"pendingRequestCount\":0}}"); return 0; }
    /* Codex says that some app has the conversation open. Then the text comes into its queue. */
    if (n > 2 && !wcscmp(w[2], L"app-server")) {
        static char line[200000];
        while (fgets(line, sizeof line, stdin)) {
            puts(strstr(line, "\"method\":\"initialize\"") ? "{\"id\":1,\"result\":{}}" : "{\"id\":2,\"error\":{\"code\":-32600,\"message\":\"thread 1 already has an active writer\"}}");
            fflush(stdout);
        }
        return 0;
    }
    FILE *f = fopen(getenv("GOT"), "ab");
    for (int i = 1; i < n; i++) { char b[200000]; WideCharToMultiByte(CP_UTF8, 0, w[i], -1, b, sizeof b, 0, 0); fprintf(f, "%s\n", b); }
    int c; while ((c = getchar()) != EOF) fputc(c, f);
    fprintf(f, "=====\n"); fclose(f); return 0;
}
