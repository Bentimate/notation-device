// Fallback used only if the main build does not provide a generated muse_framework_config.h
// (5.0's fontsdatabase.cpp includes it). fonts.cmake puts this directory LAST on the include path.
// It must NOT define MUSE_MODULE_DRAW_USE_QTFONTMETRICS (we have no Qt).
#pragma once
