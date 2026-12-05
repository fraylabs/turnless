import Constants from "expo-constants";

import { SettingsLegalDocumentRouteScreen } from "./components/SettingsLegalDocumentRouteScreen";
import { LEGAL_URL, T3_CODE_LICENSE_URL } from "./lib/legal-document-url";

export function SettingsLegalRouteScreen() {
  const isTurnlessBuild = Constants.expoConfig?.extra?.turnlessBuild === true;
  return (
    <SettingsLegalDocumentRouteScreen
      documentName={isTurnlessBuild ? "T3 Code License" : "Legal"}
      documentUrl={isTurnlessBuild ? T3_CODE_LICENSE_URL : LEGAL_URL}
    />
  );
}
