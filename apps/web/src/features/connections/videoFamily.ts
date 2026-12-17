import { useTranslation } from "react-i18next";

export function useVideoFamilyOptions() {
  const { t } = useTranslation();
  return [
    { value: "dvrip_sofia", label: t("connectionConfig.fields.familyDvripSofia", "DVRIP / Sofia (XMeye)") },
    { value: "dahua", label: t("connectionConfig.fields.familyDahua", "Dahua") },
    { value: "hikvision", label: t("connectionConfig.fields.familyHikvision", "Hikvision") },
    { value: "onvif", label: t("connectionConfig.fields.familyOnvif", "ONVIF") },
  ];
}
