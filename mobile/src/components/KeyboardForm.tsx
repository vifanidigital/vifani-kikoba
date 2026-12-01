import type { ComponentProps, PropsWithChildren } from 'react';
import { ScrollView, TextInput } from 'react-native';

import { noteActivity } from '../utils/sessionActivity';

export function FormTextInput({ onChangeText, ...props }: ComponentProps<typeof TextInput>) {
  return <TextInput {...props} onChangeText={text => { noteActivity(); onChangeText?.(text); }} />;
}

export function FormKeyboardProvider({ children }: PropsWithChildren) {
  return <>{children}</>;
}

export function FormScrollView(props: ComponentProps<typeof ScrollView>) {
  return <ScrollView keyboardShouldPersistTaps="handled" {...props} />;
}
