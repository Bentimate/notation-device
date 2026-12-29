// Qt-free, settings-free IEngravingConfiguration (desktop defaults).
#pragma once

#include <vector>

#include "engraving/iengravingconfiguration.h"

namespace mscz {
class EngravingConfiguration : public mu::engraving::IEngravingConfiguration
{
public:
    EngravingConfiguration();

    // --- ours: not part of the interface ---
    // The page size is what DefaultStyle::init(..., defaultPageSize()) is given at start-up.
    // Desktop: Letter if PAPERSIZE=letter or a North-American locale, otherwise A4. Default here: A4.
    void setDefaultPageSizeLetter(bool letter);
    void setAppDataPath(const muse::io::path_t& path) { m_appDataPath = path; }

    muse::io::path_t appDataPath() const override;

    muse::io::path_t defaultStyleFilePath() const override;
    void setDefaultStyleFilePath(const muse::io::path_t& path) override;
    muse::async::Channel<muse::io::path_t> defaultStyleFilePathChanged() const override;

    muse::io::path_t partStyleFilePath() const override;
    void setPartStyleFilePath(const muse::io::path_t& path) override;
    muse::async::Channel<muse::io::path_t> partStyleFilePathChanged() const override;

    mu::engraving::SizeF defaultPageSize() const override;

    bool canLayoutIcons() const override;
    mu::engraving::String iconsFontFamily() const override;

    mu::engraving::Color defaultColor() const override;
    mu::engraving::Color scoreInversionColor() const override;
    mu::engraving::Color lassoColor() const override;
    mu::engraving::Color warningColor() const override;
    mu::engraving::Color warningSelectedColor() const override;
    mu::engraving::Color criticalColor() const override;
    mu::engraving::Color criticalBackgroundColor() const override;
    mu::engraving::Color criticalSelectedColor() const override;
    mu::engraving::Color thumbnailBackgroundColor() const override;
    mu::engraving::Color noteBackgroundColor() const override;
    mu::engraving::Color fontPrimaryColor() const override;
    mu::engraving::Color voiceColor(mu::engraving::voice_idx_t voiceIdx) const override;

    double guiScaling() const override;

    mu::engraving::Color selectionColor(mu::engraving::voice_idx_t voiceIndex = 0, bool itemVisible = true,
                                        bool itemIsUnlinkedFromScore = false) const override;
    void setSelectionColor(mu::engraving::voice_idx_t voiceIndex, mu::engraving::Color color) override;
    muse::async::Channel<mu::engraving::voice_idx_t, mu::engraving::Color> selectionColorChanged() const override;

    bool dynamicsApplyToAllVoices() const override;
    void setDynamicsApplyToAllVoices(bool v) override;
    muse::async::Channel<bool> dynamicsApplyToAllVoicesChanged() const override;

    bool autoUpdateFretboardDiagrams() const override;
    void setAutoUpdateFretboardDiagrams(bool v) override;
    muse::async::Channel<bool> autoUpdateFretboardDiagramsChanged() const override;

    mu::engraving::Color formattingColor() const override;
    muse::async::Channel<mu::engraving::Color> formattingColorChanged() const override;

    mu::engraving::Color invisibleColor() const override;
    muse::async::Channel<mu::engraving::Color> invisibleColorChanged() const override;

    mu::engraving::Color unlinkedColor() const override;
    muse::async::Channel<mu::engraving::Color> unlinkedColorChanged() const override;

    mu::engraving::Color frameColor() const override;
    muse::async::Channel<mu::engraving::Color> frameColorChanged() const override;

    mu::engraving::Color scoreGreyColor() const override;

    mu::engraving::Color highlightSelectionColor(mu::engraving::voice_idx_t voiceIndex = 0) const override;

    const DebuggingOptions& debuggingOptions() const override;
    void setDebuggingOptions(const DebuggingOptions& options) override;
    muse::async::Notification debuggingOptionsChanged() const override;

    bool isAccessibleEnabled() const override;

    bool doNotSaveEIDsForBackCompat() const override;
    void setDoNotSaveEIDsForBackCompat(bool doNotSave) override;

    bool allowReadingImagesFromOutsideMscz() const override;

    bool guitarProImportExperimental() const override;
    bool negativeFretsAllowed() const override;
    void setGuitarProMultivoiceEnabled(bool multiVoice) override;
    bool guitarProMultivoiceEnabled() const override;
    bool minDistanceForPartialSkylineCalculated() const override;
    bool specificSlursLayoutWorkaround() const override;
    bool preferSameStringForTranspose() const override;
    void setPreferSameStringForTranspose(bool preferSameString) override;

    int maxScaledImageDim() const override;
    void setMaxScaledImageDim(int maxDim) override;

private:
    muse::io::path_t m_appDataPath = "/appdata";
    muse::io::path_t m_defaultStyleFilePath;
    muse::io::path_t m_partStyleFilePath;
    mu::engraving::SizeF m_pageSize;

    std::vector<mu::engraving::Color> m_voiceColors;   // VOICES + 1 ("all voices" last)
    mu::engraving::Color m_formattingColor;
    mu::engraving::Color m_frameColor;
    mu::engraving::Color m_scoreGreyColor;
    mu::engraving::Color m_invisibleColor;
    mu::engraving::Color m_unlinkedColor;

    bool m_dynamicsApplyToAllVoices = true;
    bool m_autoUpdateFretboardDiagrams = true;
    bool m_doNotSaveEIDs = false;
    bool m_multiVoice = false;
    int m_maxScaledImageDim = 4096;

    DebuggingOptions m_debuggingOptions;

    muse::async::Channel<muse::io::path_t> m_defaultStyleFilePathChanged;
    muse::async::Channel<muse::io::path_t> m_partStyleFilePathChanged;
    muse::async::Channel<mu::engraving::voice_idx_t, mu::engraving::Color> m_voiceColorChanged;
    muse::async::Channel<bool> m_dynamicsApplyToAllVoicesChanged;
    muse::async::Channel<bool> m_fretboardDiagramsAutoUpdateChanged;
    muse::async::Channel<mu::engraving::Color> m_formattingColorChanged;
    muse::async::Channel<mu::engraving::Color> m_invisibleColorChanged;
    muse::async::Channel<mu::engraving::Color> m_unlinkedColorChanged;
    muse::async::Channel<mu::engraving::Color> m_frameColorChanged;
    muse::async::Notification m_debuggingOptionsChanged;
};
}
