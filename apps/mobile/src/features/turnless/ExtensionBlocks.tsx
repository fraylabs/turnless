import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/AppText";
import { ControlPill } from "../../components/ControlPill";
import {
  EXTENSION_LIMITS,
  formReady,
  type ExtensionBlock,
  type ExtensionField,
  type ExtensionOpen,
  type ExtensionParams,
  type FormAfterAction,
  type FormValues,
} from "./extensionBlocks";
import { NotSavedBlock } from "./NotSavedBlock";

const TONE_CLASS = {
  plain: "text-sm text-foreground",
  muted: "text-sm text-foreground-muted",
  error: "text-sm text-danger-foreground",
  success: "text-sm text-foreground",
} as const;

function SearchBlock(props: {
  readonly block: Extract<ExtensionBlock, { type: "search" }>;
  readonly params: ExtensionParams;
  readonly onSearch: (param: string, text: string) => void;
}) {
  const [text, setText] = useState(props.params[props.block.param] ?? "");
  return (
    <TextInput
      value={text}
      onChangeText={setText}
      placeholder={props.block.placeholder ?? "Search"}
      autoCapitalize="none"
      autoCorrect={false}
      maxLength={EXTENSION_LIMITS.param}
      returnKeyType="search"
      onSubmitEditing={() => props.onSearch(props.block.param, text)}
      accessibilityLabel={props.block.placeholder ?? "Search"}
    />
  );
}

function ListBlock(props: {
  readonly block: Extract<ExtensionBlock, { type: "list" }>;
  readonly onOpen: (open: ExtensionOpen) => void;
}) {
  if (props.block.items.length === 0)
    return props.block.empty ? <Text className={TONE_CLASS.muted}>{props.block.empty}</Text> : null;
  return (
    <View className="gap-2">
      {props.block.items.map((item, index) => {
        const body = (
          <>
            <Text className="text-base font-t3-bold text-foreground">{item.title}</Text>
            {item.subtitle ? <Text className="text-xs text-foreground-muted">{item.subtitle}</Text> : null}
          </>
        );
        const open = item.open;
        return open ? (
          <Pressable
            key={index}
            accessibilityRole="button"
            onPress={() => props.onOpen(open)}
            className="rounded-2xl bg-card px-4 py-3 active:opacity-70"
          >
            {body}
          </Pressable>
        ) : (
          <View key={index} className="rounded-2xl bg-card px-4 py-3">
            {body}
          </View>
        );
      })}
    </View>
  );
}

function Field(props: {
  readonly field: ExtensionField;
  readonly value: string;
  readonly onChange: (value: string) => void;
}) {
  const { field } = props;
  const secret = field.kind === "secret";
  return (
    <View className="gap-1">
      <Text className="text-sm font-t3-medium text-foreground">{field.label}</Text>
      <TextInput
        value={props.value}
        onChangeText={props.onChange}
        placeholder={field.placeholder}
        maxLength={field.max}
        multiline={field.kind === "multiline"}
        // Secret values use secure entry and live only in this form's state.
        secureTextEntry={secret}
        autoCapitalize={secret ? "none" : undefined}
        autoCorrect={secret ? false : undefined}
        autoComplete={secret ? "off" : undefined}
        textContentType={secret ? "none" : undefined}
        accessibilityLabel={field.label}
      />
    </View>
  );
}

function FormBlock(props: {
  readonly block: Extract<ExtensionBlock, { type: "form" }>;
  readonly onSubmit: (
    block: Extract<ExtensionBlock, { type: "form" }>,
    values: FormValues,
  ) => Promise<FormAfterAction>;
}) {
  const [values, setValues] = useState<FormValues>({});
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<FormAfterAction["message"]>(null);
  const ready = formReady(props.block.fields, values) && !sending;
  const submit = async () => {
    if (!ready) return;
    setSending(true);
    setMessage(null);
    const after = await props.onSubmit(props.block, values);
    setSending(false);
    setValues(after.values);
    setMessage(after.message);
  };
  return (
    <View className="gap-3">
      {props.block.fields.map((field) => (
        <Field
          key={field.name}
          field={field}
          value={values[field.name] ?? ""}
          onChange={(value) => setValues((current) => ({ ...current, [field.name]: value }))}
        />
      ))}
      <ControlPill
        variant="primary"
        label={sending ? "Sending…" : props.block.submit.label}
        disabled={!ready}
        onPress={() => void submit()}
      />
      {message?.tone === "success" ? <Text className={TONE_CLASS.success}>{message.text}</Text> : null}
      {message?.tone === "error" ? <NotSavedBlock reason={message.text} /> : null}
    </View>
  );
}

/** Draws a parsed extension screen's blocks natively. Strings are shown as plain text. */
export function ExtensionBlocks(props: {
  readonly blocks: ReadonlyArray<ExtensionBlock>;
  readonly params: ExtensionParams;
  readonly onOpen: (open: ExtensionOpen) => void;
  readonly onSearch: (param: string, text: string) => void;
  readonly onSubmit: (
    block: Extract<ExtensionBlock, { type: "form" }>,
    values: FormValues,
  ) => Promise<FormAfterAction>;
}) {
  return (
    <View className="gap-4">
      {props.blocks.map((block, index) => {
        switch (block.type) {
          case "text":
            return (
              <Text key={index} className={TONE_CLASS[block.tone ?? "plain"]}>
                {block.text}
              </Text>
            );
          case "search":
            return <SearchBlock key={index} block={block} params={props.params} onSearch={props.onSearch} />;
          case "list":
            return <ListBlock key={index} block={block} onOpen={props.onOpen} />;
          case "form":
            return <FormBlock key={index} block={block} onSubmit={props.onSubmit} />;
          case "button":
            return (
              <ControlPill
                key={index}
                variant="pill"
                label={block.label}
                onPress={() => props.onOpen(block.open)}
              />
            );
        }
      })}
    </View>
  );
}
