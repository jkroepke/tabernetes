// Streams of Node.js for the browser, with the one call that readable-stream lacks:
// Watch and Log read the body of a response with it.
// readable-stream is CommonJS, and "export *" of it is empty in the dev server of Vite.
import stream from "readable-stream";

const { Readable: Base } = stream;
export const { Duplex, PassThrough, Transform, Writable, finished, pipeline } = stream;

export class Readable extends Base {
  static fromWeb(body) {
    const reader = body.getReader();
    return new Base({
      read() {
        reader.read().then(({ done, value }) => this.push(done ? null : value), (err) => {
          // Log has no listener for errors, so the abort of a log is its end, not an
          // uncaught error in the page. Watch has one.
          if (err.name === "AbortError" && !this.listenerCount("error")) this.push(null);
          else this.destroy(err);
        });
      },
      destroy(err, done) {
        reader.cancel(err).then(() => done(err), () => done(err));
      },
    });
  }
}
