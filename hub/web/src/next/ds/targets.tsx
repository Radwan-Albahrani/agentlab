/* eslint-disable jsx-a11y/anchor-has-content, jsx-a11y/control-has-associated-label -- the row or tile fills these with its title */
import { Link } from 'react-router';

// What a pressable row or tile is, for its `render`: a page of the new hub, a link out, or an action.

/** A page of the new hub. */
export const page = (to: string) => <Link to={to} />;

/** A page elsewhere: a new tab for another site, the same tab for the classic hub. */
export const link = (href: string) =>
  /^https?:/.test(href) ? <a href={href} target="_blank" rel="noreferrer" /> : <a href={href} />;

/** Something done here. */
export const press = (onPress: () => void) => <button type="button" onClick={onPress} />;
