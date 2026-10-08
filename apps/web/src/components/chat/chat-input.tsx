"use client";

import { useState, useRef, useCallback, useEffect } from "react";
import { Send, Terminal, Square } from "lucide-react";
import { Button } from "@flowmind/ui";
import { useChatStore } from "@/hooks/chat-store";
import { ModelSelector } from "./model-selector";
import { useAuth } from "@/hooks/use-auth";
import { AUTH_CHANGED_EVENT } from "@/lib/api/core";
import type { ModelSelection } from "@/lib/api/models";
import { captureProviderAccount } from "@/lib/provider-models";

export function ChatInput() {
  const [input, setInput] = useState("");
  const [model, setModel] = useState<ModelSelection | null>(null);
  const { user } = useAuth();
  const ownerId = user?.id;
  const [showTools, setShowTools] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const { currentSessionId, sendMessage, isStreaming, stopStreaming } = useChatStore();

  useEffect(() => {
    setModel(null);
    if (!ownerId) return;
    const isOwnerCurrent = captureProviderAccount(ownerId);
    const clearChangedAccount = () => { if (!isOwnerCurrent()) setModel(null); };
    window.addEventListener(AUTH_CHANGED_EVENT, clearChangedAccount);
    window.addEventListener("storage", clearChangedAccount);
    return () => {
      window.removeEventListener(AUTH_CHANGED_EVENT, clearChangedAccount);
      window.removeEventListener("storage", clearChangedAccount);
    };
  }, [ownerId]);

  const adjustHeight = useCallback(() => {
    const ta = textareaRef.current;
    if (ta) {
      ta.style.height = "auto";
      ta.style.height = Math.min(ta.scrollHeight, 200) + "px";
    }
  }, []);

  useEffect(() => {
    adjustHeight();
  }, [input, adjustHeight]);

  const handleSend = useCallback(() => {
    const trimmed = input.trim();
    if (!trimmed || !currentSessionId || isStreaming || !user || !captureProviderAccount(user.id)()) return;
    sendMessage(trimmed, model?.modelId, undefined, model?.providerId);
    setInput("");
  }, [input, currentSessionId, isStreaming, sendMessage, model, user]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  return (
    <div className="border-t border-border bg-surface">
      <div className="mx-auto max-w-3xl px-4 py-3">
        <div className="flex items-end gap-2 rounded-xl border border-input bg-background px-3 py-2 focus-within:ring-1 focus-within:ring-ring transition-shadow">
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Type a message..."
            rows={1}
            disabled={!currentSessionId || isStreaming}
            className="flex-1 resize-none bg-transparent text-sm text-foreground placeholder:text-muted-foreground outline-none py-1.5 max-h-[200px]"
          />

          <div className="flex items-center gap-1 shrink-0">
            <ModelSelector
              selectedModel={model}
              onModelChange={setModel}
              disabled={!currentSessionId || isStreaming}
            />

            <button
              onClick={() => setShowTools(!showTools)}
              className={`p-1.5 rounded-md transition-colors ${
                showTools
                  ? "text-primary bg-primary/10"
                  : "text-muted-foreground hover:text-foreground hover:bg-accent"
              }`}
              aria-label="Toggle tools"
            >
              <Terminal className="h-4 w-4" />
            </button>

            {isStreaming ? (
              <Button
                size="icon"
                className="h-8 w-8 shrink-0 bg-destructive/10 text-destructive hover:bg-destructive/20"
                onClick={stopStreaming}
                aria-label="Stop streaming"
              >
                <Square className="h-4 w-4" />
              </Button>
            ) : (
              <Button
                size="icon"
                className="h-8 w-8 shrink-0"
                onClick={handleSend}
                disabled={!input.trim() || !currentSessionId || isStreaming}
                aria-label="Send message"
              >
                <Send className="h-4 w-4" />
              </Button>
            )}
          </div>
        </div>

        <p className="mt-1.5 text-[10px] text-muted-foreground text-center">
          Enter to send &middot; Shift+Enter for new line
        </p>
      </div>
    </div>
  );
}
