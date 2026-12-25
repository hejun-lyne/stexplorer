export type Styles = {
  container: string;
  content: string;
  empty: string;
  emptyDesc: string;
  emptyIcon: string;
  emptyTitle: string;
  generatedAt: string;
  markdown: string;
  "md-table-wrapper": string;
  status: string;
  title: string;
  toolbar: string;
};

export type ClassNames = keyof Styles;

declare const styles: Styles;

export default styles;
