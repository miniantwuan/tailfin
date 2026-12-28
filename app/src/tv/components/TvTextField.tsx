// A text field for the remote: focus it with the D-pad, press Select and Android TV's on-screen keyboard
// opens (with voice on most remotes). Focused: the ring around the field (§9).
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { Text, TextInput, View, type TextInputInstance, type TextInputProps } from 'react-native';
import { colors, radius, space, tvType } from '../../lib/theme';
import { requestFocus } from '../lib/focus';
import { Ring } from './Focus';

export const TvTextField = forwardRef<TextInputInstance, TextInputProps & { label: string; hint?: string; preferred?: boolean; /** No visible label (the placeholder says it); screen readers still hear `label`. */ hideLabel?: boolean }>(function TvTextField(
  { label, hint, preferred, hideLabel, onFocus, onBlur, style, ...rest },
  ref,
) {
  const [focused, setFocused] = useState(false);
  // As the buttons do: ask for the landing focus explicitly too, in case another view wins the native race.
  const own = useRef<TextInputInstance>(null);
  useImperativeHandle(ref, () => own.current as TextInputInstance, []);
  useEffect(() => {
    if (!preferred) return;
    const t = setTimeout(() => requestFocus(own.current), 60);
    return () => clearTimeout(t);
  }, [preferred]);
  return (
    <View style={{ gap: space.xs }}>
      {hideLabel ? null : <Text style={tvType.label}>{label}</Text>}
      <Ring focused={focused} radius={radius.md}>
        <TextInput
          ref={own}
          {...rest}
          hasTVPreferredFocus={preferred}
          accessibilityLabel={label}
          accessibilityHint={hint}
          placeholderTextColor={colors.textDim}
          onFocus={(e) => {
            setFocused(true);
            onFocus?.(e);
          }}
          onBlur={(e) => {
            setFocused(false);
            onBlur?.(e);
          }}
          style={[tvType.body, { minHeight: 48, paddingHorizontal: space.lg, backgroundColor: colors.surface, borderRadius: radius.md, color: colors.text }, style]}
        />
      </Ring>
      {hint ? <Text style={tvType.label}>{hint}</Text> : null}
    </View>
  );
});
