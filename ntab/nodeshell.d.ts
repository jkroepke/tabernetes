export declare function openShell(handle: any, element: any, { command, openTerm }: {
    command?: string[] | undefined;
    openTerm: any;
}): Promise<{
    terminal: any;
    exited: Promise<any>;
    close: () => void;
}>;
