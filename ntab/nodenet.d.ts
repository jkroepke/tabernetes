import { Router } from "../vm/host/router.mjs";
export type Host = {
    images: import("../vm/api/images.mjs").Images;
    /**
     * opens the layers of an image for the machine
     */
    openLayers: (image: object) => Promise<object>;
    /**
     * a message to Go
     */
    post: (message: object) => void;
    /**
     * the id of a connection that the node opens
     */
    nextID: () => number;
    /**
     * the connections and flows, by id
     */
    conns: Map<number, object>;
    /**
     * passes the events of a TCP connection to the page
     */
    wire: (id: number, conn: object) => void;
    setInternet: (option: object, net: object) => void;
    /**
     * the way to the internet, while
     */
    internet: import("../ctab/gateway.js").Gateway;
    /**
     * says that there is one
     */
    online: boolean;
    /**
     * the address of what goes through fetch()
     */
    FETCH: string;
    /**
     * the way to Go for the flows of the node, with nodePeer (links.js) at its other end
     */
    uplink: Promise<MessagePort>;
};
export declare const lateLayers: (config: any) => number;
export declare function nodeNetwork(host: any, machine: any, m: any, image: any): Router;
