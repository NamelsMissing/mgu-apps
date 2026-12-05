void *dlsym(void *handle, const char *symbol) { (void)handle; (void)symbol; return 0; }
void *dlvsym(void *handle, const char *symbol, const char *version) { (void)handle; (void)symbol; (void)version; return 0; }
