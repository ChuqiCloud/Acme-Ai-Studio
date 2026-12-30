import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { theme } from './theme';

export interface QrScannerProps {
  onScanned(payload: string): void;
  onCancel(): void;
}

/** Camera QR scanner used by pairing (P4-03). Camera permission is requested on open. */
export function QrScanner(props: QrScannerProps) {
  const [permission, requestPermission] = useCameraPermissions();
  const [handled, setHandled] = useState(false);

  if (permission === null) {
    return (
      <View style={styles.center}>
        <Text style={styles.text}>正在检查相机权限…</Text>
      </View>
    );
  }
  if (!permission.granted) {
    return (
      <View style={styles.center}>
        <Text style={styles.text}>扫描二维码需要相机权限。</Text>
        <Pressable style={styles.primary} onPress={() => void requestPermission()} accessibilityRole="button" accessibilityLabel="允许使用相机">
          <Text style={styles.primaryText}>允许使用相机</Text>
        </Pressable>
        <Pressable style={styles.ghost} onPress={props.onCancel} accessibilityRole="button" accessibilityLabel="返回手动输入">
          <Text style={styles.ghostText}>改为手动输入</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <View style={styles.fill}>
      <CameraView
        style={styles.fill}
        facing="back"
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        onBarcodeScanned={handled ? undefined : (result) => {
          if (handled) return;
          setHandled(true);
          props.onScanned(result.data);
        }}
      />
      <View style={styles.overlay}>
        <Text style={styles.overlayText}>把电脑上的配对二维码放进框里</Text>
        <Pressable style={styles.ghost} onPress={props.onCancel} accessibilityRole="button" accessibilityLabel="取消扫码">
          <Text style={styles.ghostText}>取消</Text>
        </Pressable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, backgroundColor: '#000' },
  center: { flex: 1, backgroundColor: theme.color.bg, alignItems: 'center', justifyContent: 'center', padding: theme.space.xl },
  text: { color: theme.color.text, fontSize: theme.font.md, marginBottom: theme.space.lg, textAlign: 'center' },
  overlay: { position: 'absolute', bottom: 0, left: 0, right: 0, padding: theme.space.xl, backgroundColor: 'rgba(0,0,0,0.45)' },
  overlayText: { color: '#fff', fontSize: theme.font.md, textAlign: 'center', marginBottom: theme.space.md },
  primary: { backgroundColor: theme.color.accent, borderRadius: theme.radius.sm, minHeight: theme.touch.minHeight, paddingHorizontal: theme.space.lg, alignItems: 'center', justifyContent: 'center', minWidth: 200 },
  primaryText: { color: theme.color.bg, fontWeight: '700' },
  ghost: { minHeight: theme.touch.minHeight, alignItems: 'center', justifyContent: 'center', paddingHorizontal: theme.space.lg, marginTop: theme.space.sm },
  ghostText: { color: theme.color.text, fontSize: theme.font.md },
});
