// Copyright (c) Microsoft Corporation. All rights reserved.
// Licensed under the MIT license. See LICENSE file in the project root for details.

import { Protocol as Cdp } from "devtools-protocol/types/protocol";
import { ProcessedCDPMessage } from "./ICDPMessageHandler";
import { CDP_API_NAMES } from "./CDPAPINames";
import { BaseCDPMessageHandler } from "./baseCDPMessageHandler";

export class HermesCDPMessageHandler extends BaseCDPMessageHandler {
    /**
     * @description The Hermes native functions calls mark in call stack
     * @type {string}
     */
    private readonly HERMES_NATIVE_FUNCTION_NAME: string = "(native)";

    /**
     * @description Equals to 0xfffffff - the scriptId returned by Hermes debugger, that means "invalid script ID"
     * @type {string}
     */
    private readonly HERMES_NATIVE_FUNCTION_SCRIPT_ID: string = "4294967295";

    /**
     * @description Ids for the commands the proxy sends the app itself, above any id the debugger uses
     */
    private nextOwnCommandId: number = 1_000_000_000;

    private readonly ownCommandIds = new Set<number>();

    /**
     * @description Whether the debugger asked for a step that hasn't finished
     */
    private stepRequested: boolean = false;

    public processDebuggerCDPMessage(event: any): ProcessedCDPMessage {
        let sendBack = false;
        if (
            event.method === CDP_API_NAMES.DEBUGGER_STEP_INTO ||
            event.method === CDP_API_NAMES.DEBUGGER_STEP_OVER ||
            event.method === CDP_API_NAMES.DEBUGGER_STEP_OUT
        ) {
            this.stepRequested = true;
        } else if (
            event.method === CDP_API_NAMES.DEBUGGER_RESUME ||
            event.method === CDP_API_NAMES.CLOSE
        ) {
            this.stepRequested = false;
        }
        if (event.method === CDP_API_NAMES.DEBUGGER_SET_BREAKPOINT) {
            event = this.handleBreakpointSetting(event);
        } else if (event.method === CDP_API_NAMES.RUNTIME_CALL_FUNCTION_ON) {
            event = this.handleCallFunctionOnEvent(event);
            sendBack = true;
        }

        return {
            event,
            sendBack,
        };
    }

    public processApplicationCDPMessage(event: any): ProcessedCDPMessage {
        const sendBack = false;
        if (typeof event.id === "number" && this.ownCommandIds.delete(event.id)) {
            return { event, sendBack, drop: true };
        }
        if (event.method === CDP_API_NAMES.DEBUGGER_PAUSED) {
            if (event.params?.reason === "step" && !this.stepRequested) {
                return this.resumeStrayStep();
            }
            this.stepRequested = false;
            event = this.handlePausedEvent(event);
        } else if (event.method === CDP_API_NAMES.DEBUGGER_SCRIPT_PARSED) {
            event = this.handleScriptParsedEvent(event);
        } else if (event.result && event.result.result) {
            event = this.handleFunctionTypeResult(event);
        }

        // Handle unused console log in cdp event
        if (
            event.method === CDP_API_NAMES.RUNTIME_CONSOLE_API_CALLED &&
            String(event.params.args[0].value).includes(
                "You are using an unsupported debugging client",
            )
        ) {
            event.params.args[0].value = "";
        }

        return {
            event,
            sendBack,
        };
    }

    /**
     * Hermes ignores `silent` on Runtime.evaluate, so with pause on exceptions on, an evaluation the debugger makes
     * that throws (js-debug's Node helpers reference `require`) pauses the app. Resuming that pause while the app was
     * running other JavaScript then pauses again with reason "step", at the next statement, though nobody stepped.
     * The debugger can't place that pause and leaves the app stopped, so the proxy resumes it instead.
     */
    private resumeStrayStep(): ProcessedCDPMessage {
        const id = this.nextOwnCommandId++;
        this.ownCommandIds.add(id);
        return {
            event: { id, method: CDP_API_NAMES.DEBUGGER_RESUME, params: {} },
            sendBack: true,
        };
    }

    private handleCallFunctionOnEvent(event: any): any {
        return {
            result: {
                result: {
                    objectId: event.params.objectId,
                },
            },
            id: event.id,
        };
    }

    private handleFunctionTypeResult(event: any): any {
        if (Array.isArray(event.result.result)) {
            const results: Cdp.Runtime.PropertyDescriptor[] = event.result.result;
            results.forEach(resultObj => {
                if (
                    resultObj.value &&
                    resultObj.value.type === "function" &&
                    !resultObj.value.description
                ) {
                    resultObj.value.description = "function() { … }";
                }
            });

            event.result.result = results;
        }
        return event;
    }

    private handlePausedEvent(event: any): any {
        let callFrames: Cdp.Debugger.CallFrame[] = event.params.callFrames;

        callFrames = callFrames.filter(
            callFrame =>
                callFrame.functionName !== this.HERMES_NATIVE_FUNCTION_NAME &&
                callFrame.location.scriptId !== this.HERMES_NATIVE_FUNCTION_SCRIPT_ID,
        );
        event.params.callFrames = callFrames;

        return event;
    }

    /**
     * Strip the sourcePaths query param from sourceMapURL so that Metro
     * serves source maps with absolute file paths instead of
     * [metro-project] / [metro-watchFolders] placeholders (RN 0.85+).
     * The script URL is left untouched so setBreakpointByUrl still matches.
     */
    private handleScriptParsedEvent(event: any): any {
        if (event.params?.sourceMapURL) {
            event.params.sourceMapURL = event.params.sourceMapURL
                .replace(/([&?])sourcePaths=[^&#]*/g, "$1")
                .replace(/\?&/, "?")
                .replace(/\?$/, "");
        }
        return event;
    }

    private handleBreakpointSetting(event: any): any {
        if (event.params) {
            delete event.params.location.columnNumber;
        }
        return event;
    }
}
