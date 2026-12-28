/** A failed read, with a way to try again without leaving the page. */
export default function LoadError({ retry, children = "讀取失敗。" }: { retry: () => unknown; children?: string }) {
  return (
    <p className="error" role="alert">
      {children}
      <button type="button" className="link" onClick={() => void retry()}>重試</button>
    </p>
  );
}
