Import("env")

# Native ([env:native]) Unity tests are header-only pure-logic suites under
# test/ and must build on the Linux host without pulling in the project's
# Arduino.h-dependent src/*.cpp translation units:
#
#   - src/ stays out of test builds: [env:native] sets
#     `build_src_filter = -<*>` and `test_build_src` defaults to false, so the
#     project src dir is never compiled for tests.
#
#   - Test sources are scoped to the suite currently being run. The previous
#     broad "+<**/*.cpp>" matched sibling test suites as well (the source
#     filters are a union of all "+" patterns), which linked duplicate
#     main()/setUp()/tearDown() symbols from other suites into every test
#     binary. "$PIOTEST_RUNNING_NAME" is substituted per suite at build time.
env.Append(PIOTEST_SRC_FILTER=["+<$PIOTEST_RUNNING_NAME/**/*.cpp>"])
