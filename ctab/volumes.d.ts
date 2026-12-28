export declare function removeVolume(name: any): Promise<void>;
export declare function volumeNames(): Promise<string[]>;
export declare function forgetVolumes(): Promise<void>;
export declare function openVolume(name: any): Promise<{
    data: any;
    index: never[];
}>;
