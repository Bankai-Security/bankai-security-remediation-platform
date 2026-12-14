import { useEffect } from 'react';
import LandingNav from './LandingNav';
import Hero from './Hero';
import IntegrationStrip from './IntegrationStrip';
import Pipeline from './Pipeline';
import FeatureBento from './FeatureBento';
import Trust from './Trust';
import SelfHost from './SelfHost';
import Kido from './Kido';
import Desktop from './Desktop';
import Faq from './Faq';
import FinalCta from './FinalCta';
import LandingFooter from './LandingFooter';
import './Landing.css';

export default function Landing() {
  // Arriving from another page at /#section (footer links on /docs, /terms):
  // the sections render after the lazy chunk loads, so scroll once mounted.
  useEffect(() => {
    const id = window.location.hash.slice(1);
    if (id) document.getElementById(id)?.scrollIntoView();
  }, []);

  // Light theme: the page shares the app's #F4F4F5 body background, so no
  // body-level override is needed (the old dark theme scoped one here).
  return (
    <div className="landing">
      <div id="landing-top-sentinel" aria-hidden="true" />
      <LandingNav />
      <main>
        <Hero />
        <IntegrationStrip />
        <Pipeline />
        <Kido />
        <FeatureBento />
        <Desktop />
        <Trust />
        <SelfHost />
        <Faq />
        <FinalCta />
      </main>
      <LandingFooter />
    </div>
  );
}
