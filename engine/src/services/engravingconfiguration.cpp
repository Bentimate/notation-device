#include "engravingconfiguration.h"

#include <algorithm>
#include <cmath>


using namespace mu::engraving;

namespace mscz {
namespace {
// Qt's QColor::lighter(factor) for factor > 100 (HSV value scaling), keeps alpha.
Color lighter(const Color& c, int factor)
{
    const double r = c.red() / 255.0, g = c.green() / 255.0, b = c.blue() / 255.0;
    const double mx = std::max({ r, g, b }), mn = std::min({ r, g, b });
    const double d = mx - mn;

    double h = 0.0;
    if (d > 0.0) {
        if (mx == r) {
            h = std::fmod((g - b) / d, 6.0);
        } else if (mx == g) {
            h = (b - r) / d + 2.0;
        } else {
            h = (r - g) / d + 4.0;
        }
        h *= 60.0;
        if (h < 0.0) {
            h += 360.0;
        }
    }

    int s = mx > 0.0 ? int(d / mx * 255.0 + 0.5) : 0;
    int v = int(mx * 255.0 + 0.5);

    v = v * factor / 100;
    if (v > 255) {
        s -= v - 255;
        if (s < 0) {
            s = 0;
        }
        v = 255;
    }

    const double S = s / 255.0, V = v / 255.0;
    const double C = V * S;
    const double X = C * (1.0 - std::fabs(std::fmod(h / 60.0, 2.0) - 1.0));
    const double m = V - C;
    double rr = 0, gg = 0, bb = 0;
    if (h < 60) {
        rr = C; gg = X;
    } else if (h < 120) {
        rr = X; gg = C;
    } else if (h < 180) {
        gg = C; bb = X;
    } else if (h < 240) {
        gg = X; bb = C;
    } else if (h < 300) {
        rr = X; bb = C;
    } else {
        rr = C; bb = X;
    }
    return Color(int((rr + m) * 255.0 + 0.5), int((gg + m) * 255.0 + 0.5), int((bb + m) * 255.0 + 0.5), c.alpha());
}
}

EngravingConfiguration::EngravingConfiguration()
    : m_pageSize(210.0 / 25.4, 297.0 / 25.4),   // A4 in inches, as QPageSize::A4
    m_formattingColor("#C31989"),
    m_frameColor("#A0A0A4"),
    m_scoreGreyColor("#A0A0A4"),
    m_invisibleColor("#808080"),
    m_unlinkedColor("#FF9300")
{
    m_voiceColors = {
        Color("#0065BF"),
        Color("#007F00"),
        Color("#C53F00"),
        Color("#C31989"),
        Color("#6038FC"),   // "all voices"
    };
}

void EngravingConfiguration::setDefaultPageSizeLetter(bool letter)
{
    m_pageSize = letter ? SizeF(8.5, 11.0) : SizeF(210.0 / 25.4, 297.0 / 25.4);
}

muse::io::path_t EngravingConfiguration::appDataPath() const { return m_appDataPath; }

muse::io::path_t EngravingConfiguration::defaultStyleFilePath() const { return m_defaultStyleFilePath; }

void EngravingConfiguration::setDefaultStyleFilePath(const muse::io::path_t& path)
{
    m_defaultStyleFilePath = path;
    m_defaultStyleFilePathChanged.send(path);
}

muse::async::Channel<muse::io::path_t> EngravingConfiguration::defaultStyleFilePathChanged() const
{
    return m_defaultStyleFilePathChanged;
}

muse::io::path_t EngravingConfiguration::partStyleFilePath() const { return m_partStyleFilePath; }

void EngravingConfiguration::setPartStyleFilePath(const muse::io::path_t& path)
{
    m_partStyleFilePath = path;
    m_partStyleFilePathChanged.send(path);
}

muse::async::Channel<muse::io::path_t> EngravingConfiguration::partStyleFilePathChanged() const
{
    return m_partStyleFilePathChanged;
}

SizeF EngravingConfiguration::defaultPageSize() const { return m_pageSize; }

bool EngravingConfiguration::canLayoutIcons() const { return false; }

String EngravingConfiguration::iconsFontFamily() const { return String(); }

Color EngravingConfiguration::defaultColor() const { return Color::BLACK; }
Color EngravingConfiguration::scoreInversionColor() const { return Color(220, 220, 220); }
Color EngravingConfiguration::lassoColor() const { return "#00323200"; }
Color EngravingConfiguration::warningColor() const { return "#808000"; }
Color EngravingConfiguration::warningSelectedColor() const { return "#565600"; }
Color EngravingConfiguration::criticalColor() const { return Color::RED; }
Color EngravingConfiguration::criticalBackgroundColor() const { return Color::RED; }
Color EngravingConfiguration::criticalSelectedColor() const { return "#8B0000"; }
Color EngravingConfiguration::thumbnailBackgroundColor() const { return Color::WHITE; }
Color EngravingConfiguration::noteBackgroundColor() const { return Color::WHITE; }
Color EngravingConfiguration::fontPrimaryColor() const { return Color::BLACK; }

Color EngravingConfiguration::voiceColor(voice_idx_t voiceIdx) const
{
    return m_voiceColors[std::min<size_t>(voiceIdx, m_voiceColors.size() - 1)];
}

double EngravingConfiguration::guiScaling() const { return 1.0; }

Color EngravingConfiguration::selectionColor(voice_idx_t voice, bool itemVisible, bool itemIsUnlinkedFromScore) const
{
    Color color = itemIsUnlinkedFromScore ? unlinkedColor() : voiceColor(voice);
    if (itemVisible) {
        return color;
    }
    constexpr float tint = .6f;   // Between 0 and 1. Higher means lighter
    color.applyTint(tint);
    return color;
}

void EngravingConfiguration::setSelectionColor(voice_idx_t voiceIndex, Color color)
{
    if (voiceIndex >= m_voiceColors.size()) {
        return;
    }
    m_voiceColors[voiceIndex] = color;
    m_voiceColorChanged.send(voiceIndex, color);
}

muse::async::Channel<voice_idx_t, Color> EngravingConfiguration::selectionColorChanged() const
{
    return m_voiceColorChanged;
}

Color EngravingConfiguration::highlightSelectionColor(voice_idx_t voice) const
{
    return lighter(selectionColor(voice), 135);
}

bool EngravingConfiguration::dynamicsApplyToAllVoices() const { return m_dynamicsApplyToAllVoices; }

void EngravingConfiguration::setDynamicsApplyToAllVoices(bool v)
{
    m_dynamicsApplyToAllVoices = v;
    m_dynamicsApplyToAllVoicesChanged.send(v);
}

muse::async::Channel<bool> EngravingConfiguration::dynamicsApplyToAllVoicesChanged() const
{
    return m_dynamicsApplyToAllVoicesChanged;
}

bool EngravingConfiguration::autoUpdateFretboardDiagrams() const { return m_autoUpdateFretboardDiagrams; }

void EngravingConfiguration::setAutoUpdateFretboardDiagrams(bool v)
{
    m_autoUpdateFretboardDiagrams = v;
    m_fretboardDiagramsAutoUpdateChanged.send(v);
}

muse::async::Channel<bool> EngravingConfiguration::autoUpdateFretboardDiagramsChanged() const
{
    return m_fretboardDiagramsAutoUpdateChanged;
}

Color EngravingConfiguration::formattingColor() const { return m_formattingColor; }
muse::async::Channel<Color> EngravingConfiguration::formattingColorChanged() const { return m_formattingColorChanged; }

Color EngravingConfiguration::invisibleColor() const { return m_invisibleColor; }
muse::async::Channel<Color> EngravingConfiguration::invisibleColorChanged() const { return m_invisibleColorChanged; }

Color EngravingConfiguration::unlinkedColor() const { return m_unlinkedColor; }
muse::async::Channel<Color> EngravingConfiguration::unlinkedColorChanged() const { return m_unlinkedColorChanged; }

Color EngravingConfiguration::frameColor() const { return m_frameColor; }
muse::async::Channel<Color> EngravingConfiguration::frameColorChanged() const { return m_frameColorChanged; }

Color EngravingConfiguration::scoreGreyColor() const { return m_scoreGreyColor; }

const IEngravingConfiguration::DebuggingOptions& EngravingConfiguration::debuggingOptions() const
{
    return m_debuggingOptions;
}

void EngravingConfiguration::setDebuggingOptions(const DebuggingOptions& options)
{
    m_debuggingOptions = options;
    m_debuggingOptionsChanged.notify();
}

muse::async::Notification EngravingConfiguration::debuggingOptionsChanged() const
{
    return m_debuggingOptionsChanged;
}

bool EngravingConfiguration::isAccessibleEnabled() const { return false; }

bool EngravingConfiguration::doNotSaveEIDsForBackCompat() const { return m_doNotSaveEIDs; }
void EngravingConfiguration::setDoNotSaveEIDsForBackCompat(bool doNotSave) { m_doNotSaveEIDs = doNotSave; }

bool EngravingConfiguration::allowReadingImagesFromOutsideMscz() const { return false; }

bool EngravingConfiguration::guitarProImportExperimental() const { return false; }
bool EngravingConfiguration::negativeFretsAllowed() const { return guitarProImportExperimental(); }
void EngravingConfiguration::setGuitarProMultivoiceEnabled(bool multiVoice) { m_multiVoice = multiVoice; }
bool EngravingConfiguration::guitarProMultivoiceEnabled() const { return m_multiVoice; }
bool EngravingConfiguration::minDistanceForPartialSkylineCalculated() const { return guitarProImportExperimental(); }
bool EngravingConfiguration::specificSlursLayoutWorkaround() const { return guitarProImportExperimental(); }
bool EngravingConfiguration::preferSameStringForTranspose() const { return false; }
void EngravingConfiguration::setPreferSameStringForTranspose(bool) {}

int EngravingConfiguration::maxScaledImageDim() const { return m_maxScaledImageDim; }
void EngravingConfiguration::setMaxScaledImageDim(int maxDim) { m_maxScaledImageDim = maxDim; }
}
